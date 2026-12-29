// test/nfseWriteback.test.js — a data da NFS-e que vai ao Protheus (F2_XNFSDT) é o dia de
// Brasília. A VPS roda em UTC: depois das 21h, lá já é o dia seguinte (e, na virada do mês, o
// mês seguinte). Só a rede e o banco são falsos; nada sai do computador.
process.env.TZ = 'UTC';
process.env.PROTHEUS_NFSE_URL = 'http://protheus.invalid/rest';
process.env.PROTHEUS_API_USER = 'teste';
process.env.PROTHEUS_API_PASS = 'teste';
const test = require('node:test');
const assert = require('node:assert');

const enviados = [];
global.fetch = async (url, opts = {}) => {
  const resposta = (status, corpo) => ({ ok: true, status, text: async () => JSON.stringify(corpo) });
  if (String(url).endsWith('/NFSe/diag')) return resposta(200, { campos_ok: true });
  enviados.push(JSON.parse(opts.body));
  return resposta(201, { ok: true, acao: 'GRAVADO' });
};
const { reconciliar } = require('../services/nfseWriteback');

// data que a intranet manda ao Protheus para uma NFS-e emitida neste instante
async function dataEnviada(emitido_em) {
  enviados.length = 0;
  const linha = { id: 1, filial: '01', serie: '4', doc: '000001', cliente: '000001', loja: '01', nfse_chave: '1'.repeat(50), nfse_numero: null, emitido_em };
  const app = { services: { Pg: { connectAndQuery: async (sql) => (/^\s*SELECT/.test(sql) ? [linha] : []) } } };
  const r = await reconciliar(app, { simular: false, id: 1 });
  assert.equal(r.resumo.gravadas, 1);
  assert.equal(enviados.length, 1);
  return enviados[0].data_autorizacao;
}

test('o teste roda com o relógio da VPS (UTC)', () => {
  assert.equal(new Date('2026-12-01T00:30:00Z').getDate(), 1);
});

test('emissão às 21h30 de 30/11 vai com 30/11, não com 01/12', async () => {
  assert.equal(await dataEnviada(new Date('2026-12-01T00:30:00Z')), '2026-11-30');
});

test('emissão na noite de 31/12 não vai como janeiro do ano seguinte', async () => {
  assert.equal(await dataEnviada(new Date('2027-01-01T02:59:59Z')), '2026-12-31');
});

test('emissão de dia e a partir da meia-noite vão com o próprio dia', async () => {
  assert.equal(await dataEnviada(new Date('2026-12-14T15:00:00Z')), '2026-12-14');
  assert.equal(await dataEnviada(new Date('2027-01-01T03:00:00Z')), '2027-01-01');
});

test('sem data de emissão, não manda data (o Protheus usa a data base dele)', async () => {
  assert.equal(await dataEnviada(null), undefined);
});
