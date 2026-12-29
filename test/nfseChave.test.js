// Chave de acesso da NFS-e Nacional (50 posições). Desde 14/12/2026 o portal (Emissor Web)
// gera chaves com LETRAS no código; as emitidas pela intranet seguem só com números.
const test = require('node:test');
const assert = require('node:assert');
const { analisarChave, analisarEmissao } = require('../services/nfseChave');

const CNPJ = '09609356000100';
const PORTAL = '350550022096093560001000000000000214261270000LSLD4';
const NUMERICA = '35055002209609356000100000000000006426115762720651';

test('mantém as letras e tira espaços, pontuação e minúsculas do que foi colado', () => {
  const r = analisarChave(' 3505500.2.2 09609356000100 0000000000214 2612 70000lsld-4\n', CNPJ);
  assert.deepStrictEqual([r.erro, r.chave], [null, PORTAL]);
});

test('número da NFS-e e ano/mês de emissão saem da chave', () => {
  const r = analisarChave(PORTAL, CNPJ);
  assert.deepStrictEqual([r.numero, r.anoMes], ['214', '2026-12']);
});

test('chave só com números continua valendo', () => {
  assert.strictEqual(analisarChave(NUMERICA, CNPJ).erro, null);
});

test('chave incompleta é recusada dizendo quantos caracteres chegaram', () => {
  assert.match(analisarChave(PORTAL.slice(0, 45), CNPJ).erro, /50 caracteres.*recebidos 45/);
});

test('chave de outro prestador é recusada', () => {
  assert.match(analisarChave(PORTAL, '11222333000181').erro, /CNPJ do prestador/);
});

test('um caractere trocado é pego pelo dígito verificador', () => {
  assert.match(analisarChave(PORTAL.replace('LSLD', 'ISLD'), CNPJ).erro, /dígito verificador/);
  assert.match(analisarChave(NUMERICA.replace('5762', '5726'), CNPJ).erro, /dígito verificador/);
});

test('data de emissão do mês da chave vira meio-dia de Brasília (não muda de dia em UTC)', () => {
  const r = analisarEmissao('2026-12-22', '2026-12', '2026-12-29');
  assert.deepStrictEqual([r.erro, new Date(r.em).toISOString()], [null, '2026-12-22T15:00:00.000Z']);
});

test('data de emissão vazia ou que não existe é recusada', () => {
  for (const v of ['', null, '22/12/2026', '2026-02-31']) assert.match(analisarEmissao(v, '2026-02', '2026-12-29').erro, /data de emissão/i);
});

test('data de outro mês é recusada dizendo o mês da chave', () => {
  assert.match(analisarEmissao('2026-11-30', '2026-12', '2026-12-29').erro, /12\/2026/);
});

test('data futura é recusada', () => {
  assert.match(analisarEmissao('2026-12-30', '2026-12', '2026-12-29').erro, /futuro/);
  assert.strictEqual(analisarEmissao('2026-12-29', '2026-12', '2026-12-29').erro, null);
});

test('se o certificado não der um CNPJ de 14 dígitos, a chave não é barrada por isso', () => {
  for (const cnpj of ['', '2026', undefined]) assert.strictEqual(analisarChave(PORTAL, cnpj).erro, null);
});
