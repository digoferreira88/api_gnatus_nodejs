// Normalização do telefone para a Suri (55 + DDD + número).
// O DDI é decidido pelo TAMANHO: 55 também é DDD (Santa Maria/RS), então "começa com 55"
// não quer dizer que o número já tem DDI.
// Rodar:  npm test

const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizePhone } = require('../services/suri');

test('DDD 55 (RS) sem DDI: celular ganha o 55 do país', () => {
  assert.equal(normalizePhone('(55) 99999-8888'), '5555999998888');
});

test('DDD 55 (RS) sem DDI: fixo ganha o 55 do país', () => {
  assert.equal(normalizePhone('5532221234'), '555532221234');
});

test('DDD 55 (RS) já com DDI: não duplica', () => {
  assert.equal(normalizePhone('5555999998888'), '5555999998888');
});

test('demais DDDs, com e sem DDI, seguem iguais', () => {
  assert.equal(normalizePhone('(17) 99999-8888'), '5517999998888');
  assert.equal(normalizePhone('1733221234'), '551733221234');
  assert.equal(normalizePhone('+55 17 99999-8888'), '5517999998888');
  assert.equal(normalizePhone('005517999998888'), '5517999998888');
});

test('número incompleto, longo demais ou de outro país é recusado', () => {
  for (const t of ['', null, '81', '999998888', '551799999888877', '351912345678']) {
    assert.equal(normalizePhone(t), null, String(t));
  }
});
