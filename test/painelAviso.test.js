// Regras dos avisos aos gestores (services/painelAviso.js): funções puras.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const A = require('../services/painelAviso');

const FERIADOS = ['2027-01-01', '2027-02-08', '2027-02-09', '2027-03-26', '2027-04-21', '2027-05-01'];
const CFG = { avisoDia: 1, feriados: FERIADOS };
const meiaNoite = (dia) => new Date(`${dia}T00:00:00-03:00`);

// ---------- calendário ----------
test('04/01/2027 é o envio da semana e fecha dezembro', () => {
  assert.equal(A.cicloDaSemana('2027-01-06', CFG), '2027-01-04');
  assert.equal(A.cicloDaSemana('2027-01-10', CFG), '2027-01-04');   // domingo é da semana que começou na segunda
  assert.deepEqual(A.ehFechamento('2027-01-04', CFG), { fechamento: true, mesRef: '2026-12-01' });
});

test('a segunda semana do mês não é fechamento', () => {
  assert.deepEqual(A.ehFechamento('2027-01-11', CFG), { fechamento: false, mesRef: null });
});

test('segunda e terça de Carnaval: o envio vai para quarta e o lembrete para sexta', () => {
  assert.equal(A.cicloDaSemana('2027-02-08', CFG), '2027-02-10');
  assert.equal(A.diaDoLembrete('2027-02-10', FERIADOS), '2027-02-12');
});

test('o primeiro envio de fevereiro fecha janeiro', () => {
  assert.deepEqual(A.ehFechamento('2027-02-01', CFG), { fechamento: true, mesRef: '2027-01-01' });
});

test('lembrete que cai em feriado vai para o próximo dia útil', () => {
  assert.equal(A.diaDoLembrete('2027-04-19', FERIADOS), '2027-04-22');   // 21/04 Tiradentes
  assert.equal(A.diaDoLembrete('2027-01-04', FERIADOS), '2027-01-06');
});

test('diaUtil: fim de semana e feriado não são', () => {
  assert.equal(A.diaUtil('2027-01-02', FERIADOS), false);   // sábado
  assert.equal(A.diaUtil('2027-01-01', FERIADOS), false);   // feriado
  assert.equal(A.diaUtil('2027-01-04', FERIADOS), true);
  assert.equal(A.proximoDiaUtil('2027-01-01', FERIADOS), '2027-01-04');
});

// ---------- períodos ----------
test('semanal em 31/03 compara com fevereiro até o último dia dele, não com 03/03', () => {
  const p = A.periodos({ agora: new Date('2027-03-31T11:00:00Z'), fechamento: false, mesRef: null });
  assert.deepEqual(p.atual.de, meiaNoite('2027-03-01'));
  assert.deepEqual(p.atual.ate, new Date('2027-03-31T11:00:00Z'));
  assert.deepEqual(p.anterior.de, meiaNoite('2027-02-01'));
  assert.deepEqual(p.anterior.ate, meiaNoite('2027-03-01'));
  assert.equal(p.atual.rotulo, '01/03 a 31/03');
  assert.equal(p.anterior.rotulo, '01/02 a 28/02');
});

test('semanal no meio do mês compara com os mesmos dias do mês passado', () => {
  const p = A.periodos({ agora: new Date('2027-01-11T11:00:00Z'), fechamento: false, mesRef: null });
  assert.deepEqual(p.anterior.de, meiaNoite('2026-12-01'));
  assert.deepEqual(p.anterior.ate, new Date('2026-12-11T11:00:00Z'));
  assert.equal(p.anterior.rotulo, '01/12 a 11/12');
});

test('fechamento: mês inteiro contra mês inteiro', () => {
  const p = A.periodos({ agora: new Date('2027-01-04T11:00:00Z'), fechamento: true, mesRef: '2026-12-01' });
  assert.deepEqual(p.atual.de, meiaNoite('2026-12-01'));
  assert.deepEqual(p.atual.ate, meiaNoite('2027-01-01'));
  assert.deepEqual(p.anterior.de, meiaNoite('2026-11-01'));
  assert.deepEqual(p.anterior.ate, meiaNoite('2026-12-01'));
  assert.equal(p.atual.rotulo, 'dezembro de 2026');
  assert.equal(p.anterior.rotulo, 'novembro de 2026');
});
