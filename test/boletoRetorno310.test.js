// Importacao do retorno da Del Monte (banco 310 Vortx): o arquivo "Abe" lista os
// titulos em aberto la' (ocorrencia 00). So entra na intranet o que consta no
// arquivo com nosso numero, valor e vencimento iguais aos da SE1.
// Dados ficticios no layout real (CNAB 400 padrao Bradesco).

const test = require('node:test');
const assert = require('node:assert');
const V = require('../services/boletoVortx');
const Cnab = require('../services/cnabRetornoFiltro');
const rota = require('../resources/financeiro/financeiro.boleto-310-importar-retorno');

const por = (l, ini, txt) => l.slice(0, ini) + txt + l.slice(ini + txt.length);
const header = (fundo = 'DEL MONTE FUNDO') => por(' '.repeat(400), 0,
  '02RETORNO01COBRANCA       00000000000000000653GNATUS PRODUTOS MEDICOS E ODON237' + fundo.padEnd(15) + '211226');
const detalhe = ({ prefixo = 'PED', numero = '', parcela = '01', tipo = 'DP', nn = '00000000000', oc = '00', venc = '110127', valor = 100, seu = '' }) => {
  let l = por(' '.repeat(400), 0, '1');
  if (numero) l = por(l, 37, prefixo.padEnd(3) + numero.padEnd(9) + parcela.padEnd(2) + tipo.padEnd(3));
  l = por(l, 70, nn + '0'); l = por(l, 108, oc + '211226'); l = por(l, 116, seu.padEnd(10));
  return por(l, 146, venc + String(Math.round(valor * 100)).padStart(13, '0'));
};
const arquivo = (dets, h = header()) => [h, ...dets.map(detalhe), por(' '.repeat(400), 0, '9')].join('\r\n') + '\r\n';
const se = (o) => ({ prefixo: 'PED', parcela: '01', tipo: 'DP', cliente_cod: '170000', cliente_loja: '01', cliente_nome: 'CLIENTE',
  portador: '310', agencia: '0001', conta: '11974615', bordero: '009001', valor: 100, saldo: 100, status: 'A',
  vencimento: '20270111', vencto: '20270110', ...o });

const planejar = (dets, titulos, emLotes = {}) =>
  V.planejarRetorno({ detalhes: Cnab.parseDetalhesBradesco(arquivo(dets)), titulos, emLotes });
const motivos = (p) => p.ignorados.map((x) => `${x.titulo}:${x.motivo}`);

test('importa o titulo do arquivo que bate com a SE1, com o vencimento registrado', () => {
  const p = planejar([{ numero: '090001', nn: '00010000001' }], [se({ numero: '090001', numbco: '00010000001' })]);
  assert.deepStrictEqual(p.a_importar.map((t) => [V.tituloDe(t), t.vencimento_banco]), [['PED/090001/01', '20270111']]);
  assert.deepStrictEqual([p.ignorados.length, p.fora_do_arquivo.length], [0, 0]);
});

test('titulo do borderô que nao consta no arquivo fica fora e e listado', () => {
  const p = planejar([{ numero: '090001', nn: '00010000001' }],
    [se({ numero: '090001', numbco: '00010000001' }), se({ numero: '090002', numbco: '00010000002' })]);
  assert.strictEqual(p.a_importar.length, 1);
  assert.deepStrictEqual(p.fora_do_arquivo.map(V.tituloDe), ['PED/090002/01']);
});

test('nosso numero, valor ou vencimento diferentes da SE1 nao entram', () => {
  const p = planejar([
    { numero: '090001', nn: '00010000099' }, { numero: '090002', nn: '00010000002', valor: 100.01 },
    { numero: '090003', nn: '00010000003', venc: '120127' }],
  [se({ numero: '090001', numbco: '00010000001' }), se({ numero: '090002', numbco: '00010000002' }), se({ numero: '090003', numbco: '00010000003' })]);
  assert.strictEqual(p.a_importar.length, 0);
  assert.deepStrictEqual(motivos(p), ['PED/090001/01:NOSSO_NUMERO_DIVERGENTE', 'PED/090002/01:VALOR_DIVERGENTE', 'PED/090003/01:VENCIMENTO_DIVERGENTE']);
});

test('baixa total ou parcial no Protheus nao entra (o boleto sairia pelo valor cheio)', () => {
  const p = planejar([{ numero: '090001', nn: '00010000001' }, { numero: '090002', nn: '00010000002' }],
    [se({ numero: '090001', numbco: '00010000001', status: 'B', saldo: 0 }), se({ numero: '090002', numbco: '00010000002', saldo: 40 })]);
  assert.strictEqual(p.a_importar.length, 0);
  assert.deepStrictEqual(motivos(p).sort(), ['PED/090001/01:TITULO_BAIXADO', 'PED/090002/01:BAIXA_PARCIAL']);
});

test('baixado que ja nao esta no arquivo nao aparece como problema', () => {
  const p = planejar([], [se({ numero: '090001', numbco: '00010000001', status: 'B', saldo: 0 })]);
  assert.deepStrictEqual([p.ignorados.length, p.fora_do_arquivo.length], [0, 0]);
});

test('titulo do arquivo que saiu do borderô ou do banco 310 fica fora com o motivo', () => {
  const p = planejar([{ numero: '090001', nn: '00010000001' }, { numero: '090002', nn: '00010000002' }],
    [se({ numero: '090001', numbco: '', bordero: '' })]);
  assert.strictEqual(p.a_importar.length, 0);
  assert.deepStrictEqual(motivos(p), ['PED/090001/01:SEM_BORDERO', 'PED/090002/01:NAO_LOCALIZADO']);
});

test('borderô de teste nunca entra, nem se vier no arquivo', () => {
  const p = planejar([{ numero: '090001', nn: '00010000001' }], [se({ numero: '090001', numbco: '00010000001', bordero: '001523' })]);
  assert.strictEqual(p.a_importar.length, 0);
  assert.deepStrictEqual(motivos(p), ['PED/090001/01:BORDERO_TESTE']);
});

test('linha sem nosso numero e contada a parte; ocorrencia que nao e registro nao importa', () => {
  const p = planejar([{ seu: 'HM1', valor: 500 }, { numero: '090001', nn: '00010000001', oc: '06' }, { numero: '090002', nn: '00010000002', oc: '02' }],
    [se({ numero: '090001', numbco: '00010000001' }), se({ numero: '090002', numbco: '00010000002' })]);
  assert.deepStrictEqual(p.a_importar.map((t) => t.numero), ['090002']);
  assert.deepStrictEqual(p.sem_identificacao, { linhas: 1, valor: 500 });
  assert.deepStrictEqual(p.outras_ocorrencias, { '06': 1 });
  assert.deepStrictEqual(p.fora_do_arquivo, []);        // o 06 esta no arquivo: nao e "nao consta"
});

test('ja importado nao duplica; o que saiu do lote 310 (TRANSFERIDO) pode voltar', () => {
  const lote = (status) => [{ id_lote: 10, banco_cod: '310', status_banco: status }];
  const p = planejar([{ numero: '090001', nn: '00010000001' }, { numero: '090002', nn: '00010000002' }],
    [se({ numero: '090001', numbco: '00010000001' }), se({ numero: '090002', numbco: '00010000002' })],
    { 'PED|090001|01|170000|01': lote('REGISTRADO'), 'PED|090002|01|170000|01': lote('TRANSFERIDO') });
  assert.deepStrictEqual(p.ja_importados.map((x) => x.titulo), ['PED/090001/01']);
  assert.deepStrictEqual(p.a_importar.map((t) => t.numero), ['090002']);
});

// ---------------------------------------------------------------- rota
function montar(titulos, { atrasoMs = 0 } = {}) {
  const log = []; let id = 900;
  const Pg = { connectAndQuery: async (sql, p) => {
    log.push({ sql, p });
    if (atrasoMs) await new Promise((r) => setTimeout(r, atrasoMs));
    return /INSERT INTO tab_boleto_envio_lote\s*\(/.test(sql) ? [{ id: id++ }] : [];
  } };
  const Protheus = { connectAndQuery: async (sql) => (/FROM SE1010/.test(sql) ? titulos : []) };
  const h = rota({ services: { Pg, Protheus } }).handler;
  const chamar = (body) => new Promise((ok) => {
    const res = { code: 200, status(c) { this.code = c; return this; }, json(b) { ok({ code: this.code, body: b }); } };
    h({ body, user: [{ ID: 7, NOME: 'Financeiro' }] }, res);
  });
  return { log, chamar, gravou: () => log.filter((q) => /INSERT INTO tab_boleto_envio_lote/.test(q.sql)) };
}
const b64 = (t) => Buffer.from(t, 'latin1').toString('base64');
const DOIS = [se({ numero: '090001', numbco: '00010000001' }), se({ numero: '090002', numbco: '00010000002', bordero: '009002', valor: 50, saldo: 50 }),
  se({ numero: '090003', numbco: '00010000003', bordero: '009002' })];
const ARQ2 = arquivo([{ numero: '090001', nn: '00010000001' }, { numero: '090002', nn: '00010000002', valor: 50 }]);

test('rota: simula por padrao, resume por borderô e nao grava', async () => {
  const m = montar(DOIS);
  const r = await m.chamar({ conteudo_base64: b64(ARQ2), nome_arquivo: 'abe.ret' });
  assert.strictEqual(r.code, 200, JSON.stringify(r.body));
  assert.strictEqual(r.body.simular, true);
  assert.strictEqual(r.body.data_arquivo, '20261221');
  assert.deepStrictEqual([r.body.a_importar, r.body.valor_a_importar, r.body.fora_do_arquivo], [2, 150, 1]);
  assert.deepStrictEqual(r.body.borderos.map((b) => [b.bordero, b.a_importar, b.valor, b.fora_do_arquivo]), [['009001', 1, 100, 0], ['009002', 1, 50, 1]]);
  assert.strictEqual(m.gravou().length, 0);
});

test('rota: grava um lote por borderô so com o que consta no arquivo', async () => {
  const m = montar(DOIS);
  const r = await m.chamar({ conteudo_base64: b64(ARQ2), nome_arquivo: 'abe.ret', simular: false });
  assert.strictEqual(r.code, 200, JSON.stringify(r.body));
  assert.deepStrictEqual([r.body.importados, r.body.lotes], [2, [900, 901]]);
  const ret = m.log.filter((q) => /INSERT INTO tab_boleto_envio_lote_retorno/.test(q.sql)).map((q) => [q.p.id, q.p.nn, q.p.venc, q.p.bord]);
  assert.deepStrictEqual(ret, [[900, '00010000001', '20270111', '009001'], [901, '00010000002', '20270111', '009002']]);
  assert.ok(m.log.some((q) => /tab_auditoria/.test(q.sql) && q.p.acao === 'IMPORTAR_RET_310'));
});

test('rota: recusa arquivo vazio, de outro fundo e sem linhas de titulo', async () => {
  const m = montar(DOIS);
  assert.strictEqual((await m.chamar({})).code, 400);
  const outro = await m.chamar({ conteudo_base64: b64(arquivo([{ numero: '090001', nn: '00010000001' }], header('ACREDITAR FUNDO'))), simular: false });
  assert.deepStrictEqual([outro.code, outro.body.codigo_erro], [400, 'ARQUIVO_OUTRO_BANCO']);
  const vazio = await m.chamar({ conteudo_base64: b64(arquivo([])), simular: false });
  assert.deepStrictEqual([vazio.code, vazio.body.codigo_erro], [400, 'ARQUIVO_SEM_TITULOS']);
  assert.strictEqual(m.gravou().length, 0);
});

test('rota: segunda gravacao enquanto a primeira roda e recusada', async () => {
  const m = montar(DOIS, { atrasoMs: 5 });
  const corpo = { conteudo_base64: b64(ARQ2), simular: false };
  const [a, b] = await Promise.all([m.chamar(corpo), m.chamar(corpo)]);
  assert.deepStrictEqual([a.code, b.code].sort(), [200, 409]);
  assert.strictEqual([a, b].find((x) => x.code === 409).body.codigo_erro, 'EM_ANDAMENTO');
  assert.strictEqual((await m.chamar(corpo)).code, 200);      // libera depois
});
