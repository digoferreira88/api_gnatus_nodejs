const test = require('node:test');
const assert = require('node:assert');
const S = require('../services/cobrancaStatus');

const REMOVIDOS = ['AVISO_ATRASO', 'AVISO_ATRASO_2', 'COBRANCA_ATIVA', 'COBR_POS_PROTESTO', 'COBR_POS_NEGATIVACAO', 'RETORNO_TERCEIRIZADA'];

test('status do cliente: 6 opções em ordem alfabética', () => {
  assert.deepStrictEqual(S.STATUS_CLIENTE_LIST.map((s) => s.label), [
    'Jurídico', 'Não recuperável', 'Recompra – Jurídico', 'Recompra – Não recuperável', 'Recompra – Recuperável', 'Recuperável'
  ]);
});

test('sub-status: seis removidos, os demais em ordem alfabética', () => {
  assert.strictEqual(S.STATUS_LIST.length, 24);
  REMOVIDOS.forEach((v) => assert.ok(!S.STATUS_SET.has(v), v));
  const labels = S.STATUS_LIST.map((s) => s.label);
  assert.deepStrictEqual(labels, [...labels].sort((a, b) => a.localeCompare(b, 'pt-BR')));
});

test('Acordo em andamento virou Acordo em dia sem mudar o código', () => {
  assert.strictEqual(S.LABELS.ACORDO_EM_ANDAMENTO, 'Acordo em dia');
  assert.ok(S.STATUS_SET.has('ACORDO_EM_ANDAMENTO'));
});

test('removidos ainda têm rótulo (títulos já marcados)', () => {
  REMOVIDOS.forEach((v) => assert.ok(S.LABELS[v], v));
});

test('códigos cabem em varchar(20)', () => {
  [...S.STATUS_CLIENTE_LIST, ...S.STATUS_LIST].forEach((s) => assert.ok(s.value.length <= 20, s.value));
});
