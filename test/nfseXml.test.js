// dhEmi do DPS × relógio do Sefin Nacional.
// Caso real (30/11 a 08/12/2026): o relógio do Sefin Nacional ficou ATRASADO em
// relação à hora oficial (−3 s no dhProc das notas aceitas, −5 s no header Date),
// e ele recusa a DPS cujo dhEmi passa da hora DELE: E0008 "A data de emissão da
// DPS não pode ser posterior à data do seu processamento". O relógio da VPS está
// certo (NTP, offset de 1 ms); a DPS sai com uma folga para trás.
const test = require('node:test');
const assert = require('node:assert');
const { montarDps } = require('../services/nfseXml');

const cfg = {
  codigoMunicipioPrestador: '3505500', cnpjPrestador: '09609356000100',
  inscricaoMunicipal: '080701000506', serieDps: '4', tpAmb: 1
};
const nota = {
  rps: { numero: '000147' }, dataEmissao: '2026-12-08', valor: 100,
  tomador: { cpfCnpj: '11144477735', nome: 'TESTE', endereco: {} },
  servico: { cTribNac: '080201', cTribMun: '802', discriminacao: 'TREINAMENTO', aliqIss: 3 }
};

const dhEmi = (xml) => xml.match(/<dhEmi>([^<]+)<\/dhEmi>/)[1];
const comRelogio = (iso, fn) => {
  const real = Date.now;
  Date.now = () => Date.parse(iso);
  try { return fn(); } finally { Date.now = real; }
};

test('dhEmi sai 60 s antes da hora atual por padrão', () => {
  const xml = comRelogio('2026-12-08T17:20:42Z', () => montarDps(nota, cfg).xml);
  assert.strictEqual(dhEmi(xml), '2026-12-08T14:19:42-03:00');
});

test('a folga é configurável (cfg.dhEmiAtrasoS)', () => {
  const xml = comRelogio('2026-12-08T17:20:42Z', () => montarDps(nota, { ...cfg, dhEmiAtrasoS: 120 }).xml);
  assert.strictEqual(dhEmi(xml), '2026-12-08T14:18:42-03:00');
});

test('folga 0 mantém a hora exata', () => {
  const xml = comRelogio('2026-12-08T17:20:42Z', () => montarDps(nota, { ...cfg, dhEmiAtrasoS: 0 }).xml);
  assert.strictEqual(dhEmi(xml), '2026-12-08T14:20:42-03:00');
});

test('logo após a meia-noite o dhEmi não volta para o dia anterior', () => {
  // 00:00:30 em Brasília: 60 s antes seria 23:59:30 do dia 07 (antes do dCompet 08/12).
  const xml = comRelogio('2026-12-08T03:00:30Z', () => montarDps(nota, cfg).xml);
  assert.strictEqual(dhEmi(xml), '2026-12-08T00:00:00-03:00');
  assert.match(xml, /<dCompet>2026-12-08<\/dCompet>/);
});
