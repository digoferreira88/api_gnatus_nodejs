// Carga dos cards já concluídos desde o início da conta (scripts/painel-regua-carga.js).
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const PgTeste = require('./apoio/pgTeste');
const Regua = require('../services/painelRegua');
const Carga = require('../scripts/painel-regua-carga');

const INICIO = Regua.inicioDaRegua('2026-12-01');
const no = (id, extra = {}) => ({
  id, title: `Card ${id}`, due_date: null, late: false, expired: false, createdAt: '2026-12-05T12:00:00Z',
  finished_at: '2026-12-08T12:00:00Z', done: true, assignees: [{ name: 'João' }], current_phase: { name: 'Concluído' }, ...extra
});

// Pipefy falso: conhece os cards por pipe e sabe (ou não) filtrar por data
function pipefyFalso({ cards, filtra = true, operadores = ['eq', 'gte'] }) {
  const f = async (query, v = {}) => {
    f.chamadas++;
    if (query.includes('__type')) return { __type: { enumValues: operadores.map(name => ({ name })) } };
    const pag = (lista) => {
      const de = Number(v.a || 0);
      return { pageInfo: { hasNextPage: de + 50 < lista.length, endCursor: String(de + 50) }, edges: lista.slice(de, de + 50).map(node => ({ node })) };
    };
    if (query.includes('allCards')) return { allCards: pag(filtra ? cards[v.p].filter(c => new Date(c.createdAt) >= INICIO) : cards[v.p]) };
    if (query.includes('phase(id:')) return { phase: { cards: pag(cards[v.f.replace('fim-', '')].filter(c => c.done)) } };
    throw new Error('consulta inesperada: ' + query);
  };
  f.chamadas = 0;
  return f;
}
const pipesDe = (cards) => Object.entries(cards).map(([id, cs]) => ({ id, nome: `Pipe ${id}`, fases: [{ id: `fim-${id}`, concluidos: cs.filter(c => c.done).length }] }));

test('com filtro por data, a carga usa o filtro', async () => {
  const cards = { 10: [no('1'), no('2', { createdAt: '2026-10-01T12:00:00Z' })] };
  const d = await Carga.diagnosticar({ gql: pipefyFalso({ cards }), pipes: pipesDe(cards), inicio: INICIO });
  assert.equal(d.modo, 'FILTRO');
  assert.equal(d.operador, 'gte');
});

test('filtro que o Pipefy ignora, recusa ou não tem cai na leitura das fases concluídas', async () => {
  const antigos = Array.from({ length: 120 }, (_, i) => no(String(100 + i), { createdAt: '2026-10-01T12:00:00Z' }));
  const cards = { 10: antigos, 20: [no('1')] };
  for (const op of [{ filtra: false }, { operadores: ['eq'] }]) {
    const d = await Carga.diagnosticar({ gql: pipefyFalso({ cards, ...op }), pipes: pipesDe(cards), inicio: INICIO });
    assert.equal(d.modo, 'FASES', JSON.stringify(op));
    assert.equal(d.chamadasEstimadas, 4, '3 páginas do pipe 10 e 1 do pipe 20');
  }
  const recusa = Object.assign(async (q) => { if (q.includes('__type')) return { __type: { enumValues: [{ name: 'gte' }] } }; throw new Error('campo inválido'); }, {});
  assert.equal((await Carga.diagnosticar({ gql: recusa, pipes: pipesDe(cards), inicio: INICIO })).modo, 'FASES');
});

test('nos dois modos só passa card concluído e criado desde o início', async () => {
  const cards = { 10: [no('1'), no('2', { done: false, finished_at: null }), no('3', { createdAt: '2026-12-01T01:00:00Z' })] };
  for (const modo of ['FILTRO', 'FASES']) {
    const gravados = [];
    const r = await Carga.carregar({
      gql: pipefyFalso({ cards, filtra: false }), pipes: pipesDe(cards), inicio: INICIO, modo, operador: 'gte', max: 500,
      gravar: async (pipeId, cs) => { gravados.push(...cs.map(c => `${pipeId}/${c.id}`)); return cs.length; }
    });
    assert.deepEqual(gravados, ['10/1'], modo);
    assert.equal(r.concluidos, 1);
    assert.equal(r.interrompido, false);
  }
});

test('o teto de chamadas interrompe antes de estourar e avisa', async () => {
  const muitos = Array.from({ length: 300 }, (_, i) => no(String(100 + i)));
  const cards = { 10: muitos, 20: muitos };
  const gql = pipefyFalso({ cards });
  const r = await Carga.carregar({ gql, pipes: pipesDe(cards), inicio: INICIO, modo: 'FASES', max: 4, gravar: async (_p, cs) => cs.length });
  assert.equal(gql.chamadas, 4);
  assert.equal(r.chamadas, 4);
  assert.equal(r.interrompido, true);
  assert.equal(r.concluidos, 200, 'o que já foi lido fica gravado');
});

// ---------- gravação ----------
let Pg, Gravar;
const op = { skip: PgTeste.pular };
const sql = (q, p) => Pg.pool.query(q, p).then(r => r.rows);
if (PgTeste.ligado) {
  before(async () => {
    Pg = await PgTeste.abrir('t_regua_carga', ['161-painel-regua.sql']);
    Gravar = require('../services/painelReguaGravar');
  });
  beforeEach(() => sql('TRUNCATE tab_painel_card_ciclo, tab_painel_card_evento'));
  after(() => Pg.pool.end());
}

test('concluído entra com as datas do Pipefy, e quem passou do vencimento conta como expirado', op, async () => {
  const n = await Gravar.registrarConcluidos(Pg, '10', [no('1'), no('2', { due_date: '2026-12-07T12:00:00Z' })]);
  assert.equal(n, 2);
  const c = await sql('SELECT card_id, situacao, concluido_no_prazo p, expirou_em, expirou_resp, origem FROM tab_painel_card_ciclo ORDER BY card_id');
  assert.deepEqual(c.map(x => [x.card_id, x.situacao, x.p, x.origem]), [['1', 'CONCLUIDO', true, 'CARGA'], ['2', 'CONCLUIDO', false, 'CARGA']]);
  assert.equal(c[1].expirou_em.toISOString(), '2026-12-07T12:00:00.000Z');
  assert.deepEqual(c[1].expirou_resp, ['João']);
  const e = await sql('SELECT tipo, card_id, em FROM tab_painel_card_evento ORDER BY card_id, em');
  assert.deepEqual(e.map(x => `${x.card_id} ${x.tipo} ${x.em.toISOString().slice(0, 10)}`),
    ['1 ENTROU 2026-12-05', '1 CONCLUIU 2026-12-08', '2 ENTROU 2026-12-05', '2 EXPIROU 2026-12-07', '2 CONCLUIU 2026-12-08']);
});

test('rodar de novo não duplica, e card que a leitura já acompanha não é tocado', op, async () => {
  await Gravar.registrarPipe(Pg, { pipeId: '10', lidoEm: new Date('2026-12-07T09:00:00Z'), cards: [{ ...no('9'), done: false, fase: 'Triagem' }] });
  assert.equal(await Gravar.registrarConcluidos(Pg, '10', [no('1'), no('9')]), 1);
  assert.equal(await Gravar.registrarConcluidos(Pg, '10', [no('1'), no('9')]), 0);
  assert.equal((await sql(`SELECT situacao FROM tab_painel_card_ciclo WHERE card_id = '9'`))[0].situacao, 'ABERTO');
  assert.equal((await sql('SELECT 1 FROM tab_painel_card_evento')).length, 3);
});
