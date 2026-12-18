// TES de cada item da venda B2C (services/shopifyTes.js): a matriz do Fiscal de 29/09/2026
// conferida com as vendas faturadas em 2026. Função pura. Rodar:  npm test

const test = require('node:test');
const assert = require('node:assert/strict');
const { tesDoItem } = require('../services/shopifyTes');

const prod = (over = {}) => ({ codigo: '008273', descricao: 'CHICOTE', tipo: 'MR', ipi: 0, origem: '0', ...over });
const tes = (produto, onde = {}) => tesDoItem(prod(produto), { uf: 'SP', contribuinte: false, suframa: '', ...onde }).tes;

test('fabricado, importado ou com IPI sai com 530; revenda nacional, com 531', () => {
  assert.equal(tes({ tipo: 'PA', ipi: 3.25 }), '530');
  assert.equal(tes({ tipo: 'PA' }), '530');
  assert.equal(tes({ tipo: 'MR', origem: '1' }), '530');
  assert.equal(tes({ tipo: 'MR', origem: '3' }), '530');
  assert.equal(tes({ tipo: 'MR', ipi: 15 }), '530');
  assert.equal(tes({ tipo: 'MR', origem: '0' }), '531');
  assert.equal(tes({ tipo: 'MR', origem: '2' }), '531');
});

test('motor de implante AVANTI: 554 em todos os estados; a maleta avulsa, não', () => {
  for (const uf of ['SP', 'PI', 'RS']) {
    assert.equal(tes({ tipo: 'PA', descricao: 'MOTOR DE IMPLANTE AVANTI FIT (F-AVT) COM MALETA' }, { uf }), '554');
    assert.equal(tes({ tipo: 'PA', descricao: 'KIT MOTOR DE IMPLANTE AVANTI S LED (F-AVT-S) COM X20S LED COM MALETA' }, { uf }), '554');
  }
  assert.equal(tes({ tipo: 'PI', descricao: 'MALETA DE TRANSPORTE FAMÍLIA AVANTI' }), '530');
});

// A 624 (Norte, Nordeste, Centro-Oeste e ES) está bloqueada no Protheus desde junho de 2026;
// o faturamento usa a 531 nesses estados desde então.
test('compressor: 625 no Sul e Sudeste, 531 no resto e no ES', () => {
  const compressor = { descricao: 'COMPRESSOR AIR CLEAN 2 - 50L 220V' };
  for (const uf of ['SP', 'MG', 'RJ', 'PR', 'SC', 'RS']) assert.equal(tes(compressor, { uf }), '625', uf);
  for (const uf of ['ES', 'BA', 'PA', 'GO', 'DF']) assert.equal(tes(compressor, { uf }), '531', uf);
  assert.equal(tes({ descricao: 'UNID COMPRESSORA 10BPO 4P 220V' }), '531');
});

test('nobreak: 534 em SP, 598 fora', () => {
  const nobreak = { descricao: 'NOBREAK UPS XPRO TS SHARA SENOIDAL UNIVERSAL - 1500VA' };
  assert.equal(tes(nobreak), '534');
  assert.equal(tes(nobreak, { uf: 'MG' }), '598');
});

test('autoclave de revenda: 581 em SP, 583 no Sul e Sudeste, 582 no resto; a fabricada é 530', () => {
  const revenda = { descricao: 'AUTOCLAVE ODONTOLÓGICA BIOCLEAN 21L - 127V/220V' };
  assert.deepEqual(['SP', 'RJ', 'ES', 'BA'].map((uf) => tes(revenda, { uf })), ['581', '583', '582', '582']);
  assert.equal(tes({ ...revenda, tipo: 'PA', ipi: 3.25 }), '530');
});

test('computador 008027: 623 só para contribuinte de SP, MG e RJ', () => {
  const pc = { codigo: '008027', descricao: 'ALL IN ONE 21,5 POL', ipi: 15 };
  assert.equal(tes(pc, { contribuinte: true }), '623');
  assert.equal(tes(pc, { contribuinte: true, uf: 'BA' }), '530');
  assert.equal(tes(pc), '530');
});

test('sem regra, não adivinha: serviço, cliente com Suframa e UF vazia', () => {
  const r = (p, onde) => tesDoItem(prod(p), { uf: 'SP', contribuinte: false, suframa: '', ...onde });
  assert.deepEqual(r({ tipo: 'SV' }), { tes: '', erro: 'serviço 008273 sem TES definida para a loja' });
  assert.deepEqual(r({}, { uf: 'AM', suframa: '123456789' }), { tes: '', erro: 'cliente com Suframa: TES da Zona Franca a definir com o Fiscal' });
  assert.deepEqual(r({}, { uf: '' }), { tes: '', erro: 'UF do cliente vazia: sem ela não há TES' });
  assert.equal(tes({}, { uf: 'AM' }), '531');                       // pessoa física do AM, sem Suframa
});
