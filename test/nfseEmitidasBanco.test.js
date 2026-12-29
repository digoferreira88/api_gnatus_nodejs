// test/nfseEmitidasBanco.test.js — o filtro por dia da aba "Emitidas" vale pelo dia da EMISSÃO
// (tentativa sem NFS-e: o dia em que foi feita), no horário de Brasília, seja qual for o fuso do
// banco (o da VPS é UTC: lá, depois das 21h já é o dia seguinte).
// Banco de verdade, só com PG_TESTE_DATABASE (ver test/apoio/pgTeste.js).
process.env.PG_POOL_MAX = '1';                       // uma conexão só: o SET TIME ZONE vale para a consulta
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const PgTeste = require('./apoio/pgTeste');

// doc: [criada em, emitida em]; sem a segunda data = tentativa recusada
const NOTAS = {
  '000001': ['2026-11-29T23:50:00-03:00', '2026-11-29T23:50:00-03:00'],   // noite da véspera
  '000002': ['2026-11-30T00:00:00-03:00', '2026-11-30T00:00:00-03:00'],   // primeiro instante do dia
  '000003': ['2026-11-30T21:30:00-03:00', '2026-11-30T21:30:00-03:00'],   // em UTC já é 01/12
  '000004': ['2026-11-30T23:59:59-03:00', '2026-11-30T23:59:59-03:00'],
  '000005': ['2026-12-01T00:00:00-03:00', '2026-12-01T00:00:00-03:00'],
  '000006': ['2026-12-29T14:00:00-03:00', '2026-11-05T12:00:00-03:00'],   // emitida no portal, registrada depois
  '000007': ['2026-11-10T09:00:00-03:00', '2026-11-11T21:45:00-03:00'],   // recusada num dia, emitida no outro
  '000008': ['2026-11-12T22:10:00-03:00', null]
};
let Pg, rota;
const op = { skip: PgTeste.pular };
if (PgTeste.ligado) {
  before(async () => {
    Pg = await PgTeste.abrir('t_nfse_emitidas', ['83-nfse-emissao.sql']);
    for (const [doc, [criada, emitida]] of Object.entries(NOTAS)) {
      await Pg.pool.query(`INSERT INTO tab_nfse_emitida (serie, doc, cliente, loja, ambiente, status, criado_em, emitido_em) VALUES ('4', $1, '000001', '01', 'producao', $2, $3, $4)`,
        [doc, emitida ? 'EMITIDA' : 'REJEITADA', criada, emitida]);
    }
    rota = require('../resources/fiscal/fiscal.nfse-emitidas')({ services: { Pg } });
  });
  after(async () => { await Pg.pool.end(); });
}

async function listar(fuso, inicio, fim = inicio) {
  await Pg.pool.query(`SET TIME ZONE '${fuso}'`);
  let corpo;
  const res = { status() { return res; }, json(x) { corpo = x; return res; } };
  await rota.handler({ query: { inicio, fim, ambiente: 'producao' } }, res);
  return corpo.docs.map((d) => d.doc);
}

for (const fuso of ['UTC', 'America/Sao_Paulo']) {
  test(`banco em ${fuso}: 30/11 traz a nota das 21h30 e nada dos dias vizinhos`, op, async () => {
    assert.deepEqual((await listar(fuso, '2026-11-30')).sort(), ['000002', '000003', '000004']);
  });
  test(`banco em ${fuso}: 01/12 não traz as notas da noite de 30/11`, op, async () => {
    assert.deepEqual(await listar(fuso, '2026-12-01'), ['000005']);
  });
  test(`banco em ${fuso}: período de vários dias inclui o primeiro e o último inteiros`, op, async () => {
    assert.deepEqual((await listar(fuso, '2026-11-29', '2026-11-30')).sort(), ['000001', '000002', '000003', '000004']);
  });
  test(`banco em ${fuso}: nota registrada depois aparece no dia da emissão, não no do registro`, op, async () => {
    assert.deepEqual(await listar(fuso, '2026-11-05'), ['000006']);
    assert.deepEqual(await listar(fuso, '2026-12-29'), []);
  });
  test(`banco em ${fuso}: recusada num dia e emitida no outro aparece só no dia em que saiu`, op, async () => {
    assert.deepEqual(await listar(fuso, '2026-11-10'), []);
    assert.deepEqual(await listar(fuso, '2026-11-11'), ['000007']);
  });
  test(`banco em ${fuso}: tentativa sem NFS-e fica no dia em que foi feita`, op, async () => {
    assert.deepEqual(await listar(fuso, '2026-11-12'), ['000008']);
  });
  test(`banco em ${fuso}: a mais recente vem primeiro, pela mesma data do filtro`, op, async () => {
    assert.deepEqual(await listar(fuso, '2026-11-05', '2026-11-12'), ['000008', '000007', '000006']);
  });
}
