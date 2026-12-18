// Fila de pedidos da loja (resources/integracao/integracao.shopify-pedidos-lista.js):
// o que a equipe de cadastro (perm 8010, sem 8006) pode ver. O serviço Pg devolve cada
// coluna duas vezes (minúscula e MAIÚSCULA); o dado de crédito não pode sobrar em
// nenhuma das duas. Rodar:  npm test

const test = require('node:test');
const assert = require('node:assert/strict');
const Lista = require('../resources/integracao/integracao.shopify-pedidos-lista');

const linha = {
  loja: 'b2c', order_number: 990001, status: 'aguardando_cadastro', cond_pag: '400', forma_pag: '4',
  credito_score: 77, credito_resumo: 'B', decisao_motivo: 'x', decidido_por: 'fulano', simulacao: 'cond 400/forma 4',
  LOJA: 'b2c', ORDER_NUMBER: 990001, STATUS: 'aguardando_cadastro', COND_PAG: '400', FORMA_PAG: '4',
  CREDITO_SCORE: 77, CREDITO_RESUMO: 'B', DECISAO_MOTIVO: 'x', DECIDIDO_POR: 'fulano'
};

test('cadastro (sem 8006): nenhum dado de crédito, em nenhuma caixa', () => {
  const v = Lista.linhaVisivel(linha, false);
  for (const k of ['cond_pag', 'forma_pag', 'credito_score', 'credito_resumo', 'decisao_motivo', 'decidido_por', 'simulacao']) {
    assert.equal(k in v, false, k);
    assert.equal(k.toUpperCase() in v, false, k.toUpperCase());
  }
  assert.equal(v.order_number, 990001);
  assert.equal(v.status, 'aguardando_cadastro');
});

test('financeiro: tudo, só em minúsculas', () => {
  const v = Lista.linhaVisivel(linha, true);
  assert.equal(v.cond_pag, '400');
  assert.equal(v.credito_score, 77);
  assert.equal(v.simulacao, 'cond 400/forma 4');
  assert.equal('COND_PAG' in v, false);
});
