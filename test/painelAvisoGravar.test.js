// Avisos aos gestores (services/painelAvisoGravar.js) num Postgres de verdade.
// Liga só com PG_TESTE_DATABASE (ver test/apoio/pgTeste.js).
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const PgTeste = require('./apoio/pgTeste');

const MIGRATIONS = ['97-painel-config.sql', '142-painel-pipefy-espelho.sql', '146-painel-gestores-pipefy.sql',
  '161-painel-regua.sql', '162-painel-aviso-gestor.sql'];
let Pg;
const sql = (q, p) => Pg.pool.query(q, p).then(r => r.rows);

const op = { skip: PgTeste.pular };
if (PgTeste.ligado) {
  before(async () => { Pg = await PgTeste.abrir('t_aviso_gravar', MIGRATIONS); });
  after(async () => { await Pg.pool.end(); });
}

test('migration 162 pode rodar de novo e sobe com o aviso desligado', op, async () => {
  await Pg.pool.query(PgTeste.ler('162-painel-aviso-gestor.sql'));
  const [r] = await sql(`SELECT valor FROM tab_painel_aviso_config WHERE chave = 'avisoAtivo'`);
  assert.equal(r.valor, false);
  const [t] = await sql(`SELECT valor FROM tab_painel_aviso_config WHERE chave = 'templates'`);
  assert.deepEqual(t.valor, { semanal: '1847533623237397', fechamento: '1160384716897492', lembrete: '1103291726065522' });
});

test('um aviso por gestor e ciclo (fora os de teste)', op, async () => {
  const novo = (token, teste = false) => sql(`
    INSERT INTO tab_painel_aviso (ciclo, tipo, gestor_id, gestor_nome, token, teste, dados)
    VALUES ('2027-01-04', 'FECHAMENTO', 'g1', 'Ana', $1, $2, '{}')`, [token, teste]);
  await novo('tok-a');
  await novo('tok-t1', true);
  await novo('tok-t2', true);
  await assert.rejects(novo('tok-b'), (e) => e.code === '23505');
});
