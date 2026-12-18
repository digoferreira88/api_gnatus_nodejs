// De-para do pagamento estruturado do app (_pagamento_erp) para Z6_COND/Z6_FORMAPG
// (services/shopifyPagamento.js resolverApp). Só o que a tabela do usuário de 30/09 já
// define; o resto bloqueia até o Financeiro responder (Q2). Rodar:  npm test

const test = require('node:test');
const assert = require('node:assert/strict');
const P = require('../services/shopifyPagamento');

const erp = (partes) => ({
  v: 1, modo: partes.length > 1 ? 'partes' : 'unica', descontoPix: 0,
  partes: partes.map((p) => ({ formaId: 'x', tipo: 'pix', origem: 'site', nome: 'PIX', parcelas: 1, valor: 100, juros: 0, integra: true, ...p }))
});
const pick = (r) => ({ ok: r.ok, cond: r.cond, forma: r.forma, exigeCredito: r.exigeCredito });

test('pix manual à vista', () =>
  assert.deepEqual(pick(P.resolverApp(erp([{ tipo: 'pix', origem: 'manual', parcelas: 1 }]))), { ok: true, cond: '000', forma: '2', exigeCredito: true }));

test('pix do site à vista não exige crédito', () =>
  assert.deepEqual(pick(P.resolverApp(erp([{ tipo: 'pix', origem: 'site' }]))), { ok: true, cond: '000', forma: '2', exigeCredito: false }));

test('cartão do site 3x', () =>
  assert.deepEqual(pick(P.resolverApp(erp([{ tipo: 'cartao', origem: 'site', parcelas: 3 }]))), { ok: true, cond: '402', forma: '3', exigeCredito: false }));

test('cartão 8x é o teto', () => {
  assert.equal(P.resolverApp(erp([{ tipo: 'cartao', parcelas: 8 }])).cond, '407');
  assert.equal(P.resolverApp(erp([{ tipo: 'cartao', parcelas: 9, nome: 'Cartão de crédito' }])).ok, false);
});

test('boleto 5x', () =>
  assert.deepEqual(pick(P.resolverApp(erp([{ tipo: 'boleto', origem: 'manual', parcelas: 5 }]))), { ok: true, cond: '404', forma: '4', exigeCredito: true }));

// Na B2C o preço já vem com o desconto do Pix, e a 000 daria outros 5% no Protheus.
test('Pix da B2C usa a condição 001 (à vista sem desconto); o resto é igual nas duas lojas', () => {
  assert.equal(P.resolverApp(erp([{ tipo: 'pix' }]), 'b2c').cond, '001');
  assert.equal(P.resolverApp(erp([{ tipo: 'pix' }]), 'b2b').cond, '000');
  assert.equal(P.resolverApp(erp([{ tipo: 'cartao', parcelas: 3 }]), 'b2c').cond, '402');
});

test('boleto 6x não tem de-para', () =>
  assert.equal(P.resolverApp(erp([{ tipo: 'boleto', origem: 'manual', parcelas: 6, nome: 'Boleto a vencer' }])).motivo,
    'forma "Boleto a vencer" em 6x sem de-para no ERP (Q2, Financeiro)'));

test('partes não têm de-para', () => {
  const r = P.resolverApp(erp([{ tipo: 'pix' }, { tipo: 'boleto' }]));
  assert.equal(r.ok, false);
  assert.equal(r.motivo, 'pagamento em 2 partes: o pedido do ERP aceita uma condição só (Q2, Financeiro)');
});

test('financiamento não tem de-para', () =>
  assert.equal(P.resolverApp(erp([{ tipo: 'financiamento', origem: 'manual', parcelas: 24 }])).ok, false));

// A tabela de 30/09 está em reais inteiros (600–899). O centavo não pode cair no vão
// entre uma faixa e a seguinte.
test('valor com centavos fica na faixa do real inteiro', () => {
  const cond = (g, v) => { const r = P.resolver(g, v); return r.ok ? r.cond : r.motivo; };
  assert.equal(cond('Boleto 1x', 599.90), '400');
  assert.equal(cond('Credit Credit Getnet', 599.99), '400');
  assert.equal(cond('Credit Credit Getnet', 600), '401');
  assert.equal(cond('Credit Credit Getnet', 3999.5), '404');
  assert.match(cond('Boleto 1x', 600), /esse gateway vale para 300–599/);
  assert.match(cond('Getnet Pix', 299.99), /esse gateway vale para/);
});

test('juros do cliente não têm regra', () =>
  assert.equal(P.resolverApp(erp([{ tipo: 'boleto', origem: 'manual', parcelas: 3, juros: 45 }])).motivo,
    'pagamento com juros do cliente sem regra no ERP (Q2, Financeiro)'));
