// Migration 165 no Postgres de verdade.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const T = require('./apoio/chamadoTeste');
const { ler } = require('./apoio/pgTeste');

let Pg;
if (T.ligado) { before(async () => { Pg = await T.abrir('t_tap_banco'); }); after(() => Pg.pool.end()); }

test('migration roda duas vezes e um chamado tem um TAP só', { skip: T.pular }, async () => {
  await Pg.pool.query(ler('165-chamados-tap.sql'));
  const { rows } = await Pg.pool.query(`INSERT INTO tab_ti_chamado (envio_id, tipo, titulo, descricao, solicitante_id, aberto_por, setor)
    VALUES (gen_random_uuid(), 'PROJETO', 'T', 'D', 1, 1, 'FISCAL') RETURNING id`);
  await Pg.pool.query('INSERT INTO tab_ti_tap (chamado_id) VALUES ($1)', [rows[0].id]);
  await assert.rejects(Pg.pool.query('INSERT INTO tab_ti_tap (chamado_id) VALUES ($1)', [rows[0].id]), { code: '23505' });
});
