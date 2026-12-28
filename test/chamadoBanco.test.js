// Migration 164 (chamados de TI) num Postgres de verdade. Ver test/apoio/pgTeste.js.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const PgTeste = require('./apoio/pgTeste');
const { TIPOS } = require('../services/chamadoTipos');

let Pg;
const sql = (q, p) => Pg.pool.query(q, p).then(r => r.rows);
const op = { skip: PgTeste.pular };
if (PgTeste.ligado) {
  before(async () => { Pg = await PgTeste.abrir('t_chamado_banco', ['01-schema.sql', '164-chamados-ti.sql']); });
  after(async () => { await Pg.pool.end(); });
}

test('os tipos do banco são os do código, com o mesmo nome e prazo', op, async () => {
  const linhas = await sql('SELECT codigo, nome, dias_prazo FROM tab_ti_chamado_tipo');
  assert.deepEqual(Object.fromEntries(linhas.map(l => [l.codigo, [l.nome, l.dias_prazo]])),
    Object.fromEntries(Object.entries(TIPOS).map(([c, t]) => [c, [t.nome, t.dias]])));
});
test('sobe desligado para todos e com a permissão 1036', op, async () => {
  assert.equal((await sql(`SELECT valor FROM tab_ti_chamado_config WHERE chave = 'liberado'`))[0].valor, false);
  assert.equal((await sql('SELECT 1 FROM tab_intranet_permissoes WHERE id_permissao = 1036')).length, 1);
});
test('rodar de novo preserva o que a TI editou', op, async () => {
  await sql(`UPDATE tab_ti_chamado_tipo SET dias_prazo = 3 WHERE codigo = 'ACESSO'`);
  await sql(`UPDATE tab_ti_chamado_config SET valor = 'true' WHERE chave = 'liberado'`);
  await Pg.pool.query(PgTeste.ler('164-chamados-ti.sql'));
  assert.equal((await sql(`SELECT dias_prazo FROM tab_ti_chamado_tipo WHERE codigo = 'ACESSO'`))[0].dias_prazo, 3);
  assert.equal((await sql(`SELECT valor FROM tab_ti_chamado_config WHERE chave = 'liberado'`))[0].valor, true);
});
