// A leitura agendada do Pipefy (services/pipefyPainel.js) também grava o ciclo dos
// cards. Pipefy falso, Postgres de verdade.
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const PgTeste = require('./apoio/pgTeste');

let Pg, Painel, pipefy;
const sql = (q, p) => Pg.pool.query(q, p).then(r => r.rows);
const situacoes = async () => Object.fromEntries(
  (await sql('SELECT card_id, situacao, sumiu_em FROM tab_painel_card_ciclo')).map(c => [c.card_id, c.sumiu_em ? 'A CONFIRMAR' : c.situacao]));
const card = (id, extra = {}) => ({
  id, title: `Card ${id}`, due_date: null, late: false, expired: false, createdAt: '2026-12-05T12:00:00Z',
  assignees: [{ name: 'João' }], updated_at: '2026-12-06T12:00:00Z', current_phase_age: 60, ...extra
});
const pagina = (cards) => ({ pageInfo: { hasNextPage: false, endCursor: null }, edges: cards.map(node => ({ node })) });
const responder = (corpo, status = 200) => ({ ok: status === 200, status, json: async () => corpo });

// pipefy.pipes: id -> cards abertos ('ERRO' = o Pipefy falha) · pipefy.cards: resposta por id
async function fetchFalso(_url, { body }) {
  const { query, variables } = JSON.parse(body);
  pipefy.chamadas++;
  if (query.includes('organization(')) {
    return responder({ data: { organization: { pipes: Object.keys(pipefy.pipes).map(id => ({ id, name: `Pipe ${id}`, phases: [{ done: false, cards_count: 1 }] })) } } });
  }
  if (query.includes('table_records')) return responder({ data: { table_records: { pageInfo: { hasNextPage: false }, edges: [] } } });
  if (query.includes('pipe(id: $id)')) {
    const cards = pipefy.pipes[variables.id];
    if (cards === 'ERRO') return responder({ errors: [{ message: 'fora do ar' }] });
    return responder({ data: { pipe: { phases: [{ id: 'f1', name: pipefy.nomeFase || 'Triagem', done: false, cards_count: cards.length, cards: pagina(cards) }] } } });
  }
  if (pipefy.quedaNaConsulta) return responder({}, 500);
  const data = {}, errors = [];
  for (const [, alias, id] of query.matchAll(/(\w+): card\(id: (\d+)\)/g)) {
    const r = pipefy.cards[id];
    data[alias] = typeof r === 'string' ? null : query.includes('assignees') ? r : { ...r, assignees: undefined };
    if (typeof r === 'string') errors.push({ message: r, path: [alias] });
  }
  return responder({ data, ...(errors.length ? { errors } : {}) });
}
const concluido = (id) => ({ id, done: true, finished_at: '2026-12-20T13:00:00Z', current_phase: { name: 'Concluído' }, pipe: { id: '10' } });

const op = { skip: PgTeste.pular };
const fetchReal = global.fetch;
if (PgTeste.ligado) {
  before(async () => {
    process.env.PIPEFY_TOKEN = 'teste';
    Pg = await PgTeste.abrir('t_pipefy_regua', [
      '97-painel-config.sql', '137-painel-vista-historico.sql', '142-painel-pipefy-espelho.sql', '146-painel-gestores-pipefy.sql']);
    Painel = require('../services/pipefyPainel');
    global.fetch = fetchFalso;
  });
  beforeEach(() => { pipefy = { pipes: {}, cards: {}, chamadas: 0, quedaNaConsulta: false }; });
  after(() => { global.fetch = fetchReal; return Pg.pool.end(); });
}

test('sem a migration 161 o painel lê e grava como antes', op, async () => {
  pipefy.pipes = { 10: [card('1')] };
  const r = await Painel.sincronizar(Pg);
  assert.equal(r.cards, 1);
  assert.deepEqual(r.pipesComErro, []);
  assert.equal((await sql('SELECT * FROM tab_painel_pipefy_card')).length, 1);
  assert.equal((await sql(`SELECT * FROM tab_painel_historico WHERE tipo = 'total'`))[0].abertos, 1);
  assert.equal((await sql('SELECT erro FROM tab_painel_pipefy_sync ORDER BY id DESC LIMIT 1'))[0].erro, null);
  await sql(PgTeste.ler('161-painel-regua.sql'));
});

test('card concluído entre duas leituras fica com a data do Pipefy, e a consulta entra no custo', op, async () => {
  pipefy.pipes = { 10: [card('1'), card('2', { late: true })] };
  await Painel.sincronizar(Pg);
  pipefy.pipes = { 10: [card('2', { late: true })] };
  pipefy.cards = { 1: concluido('1') };
  pipefy.chamadas = 0;
  const r = await Painel.sincronizar(Pg);
  assert.deepEqual(await situacoes(), { 1: 'CONCLUIDO', 2: 'ABERTO' });
  const [c] = await sql(`SELECT concluido_em FROM tab_painel_card_ciclo WHERE card_id = '1'`);
  assert.equal(c.concluido_em.toISOString(), '2026-12-20T13:00:00.000Z');
  assert.equal(r.requisicoes, pipefy.chamadas);
  assert.equal((await sql('SELECT requisicoes FROM tab_painel_pipefy_sync ORDER BY id DESC LIMIT 1'))[0].requisicoes, pipefy.chamadas);
  const [foto] = await sql(`SELECT abertos, atrasados FROM tab_painel_regua_dia WHERE tipo = 'total'`);
  assert.deepEqual({ ...foto }, { abertos: 1, atrasados: 1 });
});

test('pipe que falha não dá card como sumido nem tira foto do dia', op, async () => {
  await sql('TRUNCATE tab_painel_card_ciclo, tab_painel_card_evento, tab_painel_regua_dia');
  pipefy.pipes = { 10: [card('1')], 20: [card('5')] };
  await Painel.sincronizar(Pg);
  await sql('TRUNCATE tab_painel_regua_dia');
  pipefy.pipes = { 10: 'ERRO', 20: [card('5')] };
  await Painel.sincronizar(Pg);
  assert.deepEqual(await situacoes(), { 1: 'ABERTO', 5: 'ABERTO' });
  assert.equal((await sql('SELECT 1 FROM tab_painel_regua_dia')).length, 0);
});

test('queda do Pipefy na confirmação não derruba a leitura; a próxima resolve', op, async () => {
  pipefy.pipes = { 10: [], 20: [card('5')] };
  pipefy.quedaNaConsulta = true;
  const r = await Painel.sincronizar(Pg);
  assert.deepEqual(r.pipesComErro, []);
  assert.deepEqual(await situacoes(), { 1: 'A CONFIRMAR', 5: 'ABERTO' });
  pipefy.quedaNaConsulta = false;
  pipefy.cards = { 1: concluido('1') };
  await Painel.sincronizar(Pg);
  assert.deepEqual(await situacoes(), { 1: 'CONCLUIDO', 5: 'ABERTO' });
});

test('na mesma consulta: excluído, sem permissão e erro passageiro têm destinos diferentes', op, async () => {
  pipefy.pipes = { 10: [card('11'), card('12'), card('13')], 20: [card('5')] };
  await Painel.sincronizar(Pg);
  pipefy.pipes = { 10: [], 20: [card('5')] };
  pipefy.cards = { 11: "Couldn't find Card with 'id'=11", 12: 'Permission denied', 13: 'Timeout on validation of query' };
  await Painel.sincronizar(Pg);
  assert.deepEqual(await situacoes(), { 1: 'CONCLUIDO', 5: 'ABERTO', 11: 'EXCLUIDO', 12: 'SAIU', 13: 'A CONFIRMAR' });
});

test('pipe desmarcado na configuração sai da conta sem virar concluído', op, async () => {
  pipefy.cards = { 13: concluido('13') };
  pipefy.pipes = { 10: [], 20: [card('5')] };
  await sql(`INSERT INTO tab_painel_pipe (pipe_id, nome, considerar) VALUES ('20', 'Pipe 20', FALSE)`);
  await Painel.sincronizar(Pg);
  assert.equal((await situacoes())['5'], 'FORA');
});

test('fase renomeada no Pipefy não gera movimento, e quem concluiu vem da consulta', op, async () => {
  await sql('TRUNCATE tab_painel_card_ciclo, tab_painel_card_evento');
  pipefy.pipes = { 10: [card('31'), card('32')] };
  await Painel.sincronizar(Pg);
  pipefy.nomeFase = 'Triagem inicial';
  pipefy.pipes = { 10: [card('31')] };
  pipefy.cards = { 32: { ...concluido('32'), assignees: [{ name: 'Maria' }] } };
  await Painel.sincronizar(Pg);
  const e = await sql(`SELECT tipo, card_id, responsaveis FROM tab_painel_card_evento WHERE tipo <> 'ENTROU' ORDER BY id`);
  assert.deepEqual(e.map(x => `${x.card_id} ${x.tipo} ${x.responsaveis}`), ['32 MUDOU_RESP Maria', '32 CONCLUIU Maria']);
  assert.equal((await sql(`SELECT fase FROM tab_painel_card_ciclo WHERE card_id = '31'`))[0].fase, 'Triagem inicial');
});

test('consulta vai em blocos de 30 cards por chamada', op, async () => {
  const ids = Array.from({ length: 65 }, (_, i) => String(1000 + i));
  pipefy.cards = Object.fromEntries(ids.map(id => [id, concluido(id)]));
  const cont = { n: 0 };
  const r = await Painel.consultarCards(ids, cont);
  assert.equal(r.size, 65);
  assert.equal(cont.n, 3);
  assert.equal(r.get('1064').card.id, '1064');
});
