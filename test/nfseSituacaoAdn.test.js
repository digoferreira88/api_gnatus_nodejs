// Situação da NFS-e no Ambiente de Dados Nacional: vale, foi cancelada ou substituída?
const test = require('node:test');
const assert = require('node:assert');
const https = require('https');
const zlib = require('zlib');
const { EventEmitter } = require('events');

// Sem certificado nem rede: troca os dois ANTES de carregar o serviço.
require('../services/nfseAssinatura').carregarCertificado = () => ({ privateKeyPem: 'k', certPem: 'c' });
let resposta, pedido;
https.request = (opcoes, cb) => {
  pedido = opcoes;
  const req = new EventEmitter();
  req.setTimeout = () => {};
  req.end = () => {
    if (resposta instanceof Error) return req.emit('error', resposta);
    const res = new EventEmitter();
    res.statusCode = resposta[0]; res.setEncoding = () => {};
    cb(res); res.emit('data', typeof resposta[1] === 'string' ? resposta[1] : JSON.stringify(resposta[1])); res.emit('end');
  };
  return req;
};
const { consultarSituacao } = require('../services/nfseDistribuicaoAdn');

const CHAVE = '350550022096093560001000000000000251261270000HHHN5';
const XML = '<NFSe><vServ>10.00</vServ></NFSe>';
const nfse = { TipoDocumento: 'NFSE', TipoEvento: null, ArquivoXml: zlib.gzipSync(XML).toString('base64') };
const evento = (TipoEvento) => ({ TipoDocumento: 'EVENTO', TipoEvento, ArquivoXml: '' });
const achou = (...LoteDFe) => [200, { StatusProcessamento: 'DOCUMENTOS_LOCALIZADOS', LoteDFe }];

test('NFS-e válida volta com o XML e sem baixa, mesmo com letras na chave', async () => {
  resposta = achou(nfse);
  assert.deepStrictEqual(await consultarSituacao(CHAVE), { xml: XML, baixa: '' });
  assert.strictEqual(`${pedido.method} ${pedido.host}${pedido.path}`, `GET adn.nfse.gov.br/contribuintes/NFSe/${CHAVE}/Eventos`);
});

test('cancelamento, substituição e pedido de cancelamento contam como baixa', async () => {
  for (const tipo of ['CANCELAMENTO', 'CANCELAMENTO_POR_SUBSTITUICAO', 'SOLICITACAO_CANCELAMENTO_ANALISE_FISCAL']) {
    resposta = achou(nfse, evento('CONFIRMACAO_TOMADOR'), evento(tipo));
    assert.strictEqual((await consultarSituacao(CHAVE)).baixa, tipo);
  }
});

test('evento que não é cancelamento não tira a validade', async () => {
  resposta = achou(nfse, evento('CONFIRMACAO_TOMADOR'));
  assert.strictEqual((await consultarSituacao(CHAVE)).baixa, '');
});

test('chave que não existe volta null', async () => {
  resposta = [404, { StatusProcessamento: 'NENHUM_DOCUMENTO_LOCALIZADO', LoteDFe: null, Erros: [{ Codigo: 'E2240' }] }];
  assert.strictEqual(await consultarSituacao(CHAVE), null);
});

test('resposta que não dá certeza vira erro, nunca "válida"', async () => {
  for (const r of [[404, '<html>não achei</html>'], [500, achou(nfse)[1]], [429, {}], achou(evento('CANCELAMENTO')), achou(), new Error('timeout')]) {
    resposta = r;
    await assert.rejects(consultarSituacao(CHAVE), /resposta inesperada do ADN|timeout/);
  }
});
