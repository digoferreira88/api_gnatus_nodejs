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

// ── Pedido do fiscal de 10/12/2026 (docs/fiscal): NBS, PIS/COFINS, IBS/CBS e 6,15% ──
// Referência: DPS das notas feitas à mão no portal (Emissor Web, versão 1.01), ex.:
// SV/000035 vServ 540,33 → vPis 3,51 / vCofins 16,21; SV/000015 202,43 → 1,32 / 6,07;
// SV/000059 5826,23 → 37,87 / 174,79.
const notaReal = (valor) => ({
  rps: { numero: '000150' }, dataEmissao: '2026-12-10', valorServicos: valor,
  discriminacao: 'TREINAMENTO - REF PEDIDO: 099999',
  tomador: { cpfCnpj: '60850229000147', razaoSocial: 'CLIENTE TESTE', codMunicipioIbge: '3550308',
    cep: '04507120', endereco: 'RUA TESTE', numero: '10', bairro: 'CENTRO' }
});
const cfgFiscal = {
  ...cfg, cTribNacPadrao: '080201', cTribMun: '802', cNBS: '1.2205.20.00', cIndOp: '100301',
  aliqIss: 0.03, pTotTribFed: 6.15, pTotTribEst: 0,
  pisCofins: { cst: '01', aliqPis: 0.65, aliqCofins: 3, tpRet: '0' }
};
const tag = (xml, t) => (xml.match(new RegExp(`<${t}>([^<]*)</${t}>`)) || [])[1];

test('PIS/COFINS sai como no portal (CST 01, 0,65/3,00, não retidos) e arredonda igual', () => {
  for (const [v, pis, cofins] of [[540.33, '3.51', '16.21'], [202.43, '1.32', '6.07'], [5826.23, '37.87', '174.79']]) {
    const xml = montarDps(notaReal(v), cfgFiscal).xml;
    assert.strictEqual(tag(xml, 'CST'), '01');
    assert.strictEqual(tag(xml, 'vBCPisCofins'), v.toFixed(2));
    assert.strictEqual(tag(xml, 'pAliqPis'), '0.65');
    assert.strictEqual(tag(xml, 'pAliqCofins'), '3.00');
    assert.strictEqual(tag(xml, 'vPis'), pis);
    assert.strictEqual(tag(xml, 'vCofins'), cofins);
    assert.strictEqual(tag(xml, 'tpRetPisCofins'), '0');
  }
});

test('ordem do XSD: tribMun → tribFed → totTrib; cNBS depois do xDescServ; IBSCBS no fim', () => {
  const xml = montarDps(notaReal(100), { ...cfgFiscal, ibsCbs: true }).xml;
  assert.ok(xml.indexOf('</tribMun><tribFed>') > 0, 'tribFed logo após tribMun');
  assert.ok(xml.indexOf('</tribFed><totTrib>') > 0, 'totTrib logo após tribFed');
  assert.match(xml, /<\/xDescServ><cNBS>122052000<\/cNBS><\/cServ>/);
  assert.match(xml, /<\/valores><IBSCBS><finNFSe>0<\/finNFSe><indFinal>0<\/indFinal><cIndOp>100301<\/cIndOp><indDest>0<\/indDest><valores><trib><gIBSCBS><CST>000<\/CST><cClassTrib>000001<\/cClassTrib><\/gIBSCBS><\/trib><\/valores><\/IBSCBS><\/infDPS>/);
});

test('com IBS/CBS ligado o DPS vai na versão 1.01; desligado, 1.00 sem o grupo (NBS continua)', () => {
  const com = montarDps(notaReal(100), { ...cfgFiscal, ibsCbs: true }).xml;
  assert.match(com, /<DPS [^>]*versao="1\.01"/);
  assert.match(com, /<IBSCBS>/);
  const sem = montarDps(notaReal(100), { ...cfgFiscal, ibsCbs: false }).xml;
  assert.match(sem, /<DPS [^>]*versao="1\.00"/);
  assert.doesNotMatch(sem, /<IBSCBS>/);
  assert.match(sem, /<cNBS>122052000<\/cNBS>/);
});

test('IBS/CBS ligado mas serviço sem cIndOp no de-para: não manda o grupo (cIndOp é obrigatório no XSD)', () => {
  const xml = montarDps(notaReal(100), { ...cfgFiscal, ibsCbs: true, cIndOp: '' }).xml;
  assert.doesNotMatch(xml, /<IBSCBS>/);
  assert.match(xml, /versao="1\.00"/);
});

test('valor aproximado: federal 6,15 por padrão; royalty imune sai com municipal 0', () => {
  const { pTotTribFed, ...semFed } = cfgFiscal;
  const xml = montarDps(notaReal(100), semFed).xml;
  assert.strictEqual(tag(xml, 'pTotTribFed'), '6.15');
  assert.strictEqual(tag(xml, 'pTotTribMun'), '3.00');
  const roy = montarDps(notaReal(100), { ...cfgFiscal, cTribNacPadrao: '030201', cTribMun: '302', aliqIss: 0, tribIssqn: '2', tpImunidade: '1' }).xml;
  assert.strictEqual(tag(roy, 'pTotTribMun'), '0.00');
  assert.match(roy, /<tribISSQN>2<\/tribISSQN><tpImunidade>1<\/tpImunidade>/);
  assert.strictEqual(tag(roy, 'vPis'), '0.65');   // imunidade é só do ISS: PIS/COFINS seguem
});

test('PIS/COFINS: sem config ou CST 00 (Nenhum) não manda o grupo; outro CST manda só CST + retenção', () => {
  assert.doesNotMatch(montarDps(notaReal(100), { ...cfgFiscal, pisCofins: null }).xml, /<tribFed>/);
  assert.doesNotMatch(montarDps(notaReal(100), { ...cfgFiscal, pisCofins: { ...cfgFiscal.pisCofins, cst: '00' } }).xml, /<tribFed>/);
  const x08 = montarDps(notaReal(100), { ...cfgFiscal, pisCofins: { ...cfgFiscal.pisCofins, cst: '08' } }).xml;
  assert.match(x08, /<tribFed><piscofins><CST>08<\/CST><tpRetPisCofins>0<\/tpRetPisCofins><\/piscofins><\/tribFed>/);
});

test('NBS fora de 9 dígitos não vai (o XSD recusaria a nota inteira)', () => {
  assert.doesNotMatch(montarDps(notaReal(100), { ...cfgFiscal, cNBS: '1.2205.20' }).xml, /<cNBS>/);
});

test('logo após a meia-noite o dhEmi não volta para o dia anterior', () => {
  // 00:00:30 em Brasília: 60 s antes seria 23:59:30 do dia 07 (antes do dCompet 08/12).
  const xml = comRelogio('2026-12-08T03:00:30Z', () => montarDps(nota, cfg).xml);
  assert.strictEqual(dhEmi(xml), '2026-12-08T00:00:00-03:00');
  assert.match(xml, /<dCompet>2026-12-08<\/dCompet>/);
});
