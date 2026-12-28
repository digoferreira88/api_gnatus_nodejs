// Status, prazo e atraso dos chamados de TI (services/chamadoRegras.js).
const test = require('node:test');
const assert = require('node:assert/strict');
const { podeMudar, hojeSP, prazoInicial, estaAtrasado, STATUS, TRABALHO } = require('../services/chamadoRegras');

test('solicitante: cancela só em Novo; confirma e reabre só em Resolvido', () => {
  assert.equal(podeMudar('NOVO', 'CANCELADO', 'SOLICITANTE'), true);
  assert.equal(podeMudar('EM_ATENDIMENTO', 'CANCELADO', 'SOLICITANTE'), false);
  assert.equal(podeMudar('RESOLVIDO', 'ENCERRADO', 'SOLICITANTE'), true);
  assert.equal(podeMudar('RESOLVIDO', 'EM_ATENDIMENTO', 'SOLICITANTE'), true);
  assert.equal(podeMudar('ENCERRADO', 'EM_ATENDIMENTO', 'SOLICITANTE'), false);
  assert.equal(podeMudar('NOVO', 'EM_ATENDIMENTO', 'SOLICITANTE'), false);
});
test('TI anda livre entre os status de trabalho, inclusive os de compra', () => {
  assert.deepEqual(TRABALHO, ['EM_ATENDIMENTO', 'AGUARDANDO_USUARIO', 'ORCAMENTO', 'APROVACAO', 'COMPRAS']);
  for (const de of ['NOVO', ...TRABALHO]) for (const para of [...TRABALHO, 'RESOLVIDO', 'CANCELADO']) {
    if (de !== para) assert.equal(podeMudar(de, para, 'TI'), true, `${de} → ${para}`);
  }
});
test('TI encerra só a partir de Resolvido e reabre Resolvido ou Encerrado', () => {
  assert.deepEqual(STATUS.filter(de => podeMudar(de, 'ENCERRADO', 'TI')), ['RESOLVIDO']);
  assert.equal(podeMudar('RESOLVIDO', 'EM_ATENDIMENTO', 'TI'), true);
  assert.equal(podeMudar('ENCERRADO', 'EM_ATENDIMENTO', 'TI'), true);
  assert.equal(podeMudar('ENCERRADO', 'COMPRAS', 'TI'), false);
});
test('Cancelado é final para todos; ninguém volta para Novo', () => {
  for (const ator of ['TI', 'SOLICITANTE']) for (const s of STATUS) {
    assert.equal(podeMudar('CANCELADO', s, ator), false);
    assert.equal(podeMudar(s, 'NOVO', ator), false);
  }
});
test('23h de Brasília ainda é o mesmo dia', () => assert.equal(hojeSP(new Date('2026-12-29T02:00:00Z')), '2026-12-28'));
test('15 dias corridos', () =>
  assert.equal(prazoInicial({ dias: 15, tipo: 'ACESSO', respostas: {}, hoje: '2026-12-28' }), '2027-01-12'));
test('Chegada usa a data de início; sem dias, fica sem prazo', () => {
  assert.equal(prazoInicial({ dias: 15, tipo: 'CHEGADA', respostas: { data_inicio: '2027-02-01' }, hoje: '2026-12-28' }), '2027-02-01');
  assert.equal(prazoInicial({ dias: null, tipo: 'PROJETO', respostas: {}, hoje: '2026-12-28' }), null);
});
test('vence hoje não está atrasado; ontem está; Resolvido e sem prazo nunca', () => {
  const h = '2026-12-28';
  assert.equal(estaAtrasado({ status: 'COMPRAS', prazo: h }, h), false);
  assert.equal(estaAtrasado({ status: 'COMPRAS', prazo: '2026-12-27' }, h), true);
  assert.equal(estaAtrasado({ status: 'RESOLVIDO', prazo: '2026-12-01' }, h), false);
  assert.equal(estaAtrasado({ status: 'NOVO', prazo: null }, h), false);
});
