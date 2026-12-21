// Gravação do ciclo dos cards (services/painelReguaGravar.js) num Postgres de verdade.
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const PgTeste = require('./apoio/pgTeste');

const MIGRATION = '161-painel-regua.sql';
let Pg, Gravar;
const L = (hora) => new Date(`2026-12-10T${hora}:00Z`);
const card = (id, extra = {}) => ({
  id, title: `Card ${id}`, due_date: null, late: false, expired: false,
  createdAt: '2026-12-05T12:00:00Z', assignees: [{ name: 'João' }], fase: 'Triagem', ...extra
});
const ler = (cards, em, pipeId = '10') => Gravar.registrarPipe(Pg, { pipeId, lidoEm: em, cards });
const sql = (q, p) => Pg.pool.query(q, p).then(r => r.rows);
const ciclo = async (id) => (await sql('SELECT * FROM tab_painel_card_ciclo WHERE card_id = $1', [id]))[0];
const eventos = async () => (await sql('SELECT tipo, card_id FROM tab_painel_card_evento ORDER BY id')).map(e => `${e.tipo} ${e.card_id}`);
const pronto = (id, extra = {}) => ({
  card: { id, done: true, finished_at: '2026-12-10T13:00:00Z', current_phase: { name: 'Concluído' }, pipe: { id: '10' }, ...extra }, erro: null
});

const op = { skip: PgTeste.pular };
if (PgTeste.ligado) {
  before(async () => {
    Pg = await PgTeste.abrir('t_regua_gravar', [MIGRATION]);
    Gravar = require('../services/painelReguaGravar');
  });
  beforeEach(() => sql('TRUNCATE tab_painel_card_ciclo, tab_painel_card_evento, tab_painel_regua_dia'));
  after(() => Pg.pool.end());
}

test('a migration pode rodar de novo sem perder a data configurada', op, async () => {
  await sql(`UPDATE tab_painel_aviso_config SET valor = '"2026-12-08"' WHERE chave = 'reguaInicio'`);
  await sql(PgTeste.ler(MIGRATION));
  assert.equal((await Gravar.lerInicio(Pg)).toISOString(), '2026-12-08T03:00:00.000Z');
  await sql(`UPDATE tab_painel_aviso_config SET valor = '"2026-12-01"' WHERE chave = 'reguaInicio'`);
});

test('duas leituras: um card andou, um sumiu e um entrou', op, async () => {
  await ler([card('1'), card('2')], L('09:00'));
  const r = await ler([card('1', { fase: 'Análise' }), card('3')], L('15:00'));
  assert.deepEqual(r, { eventos: 2, sumidos: 1 });
  assert.deepEqual(await eventos(), ['ENTROU 1', 'ENTROU 2', 'MUDOU_FASE 1', 'ENTROU 3']);
  assert.equal((await ciclo('1')).fase, 'Análise');
  assert.equal((await ciclo('2')).situacao, 'ABERTO');
  assert.ok((await ciclo('2')).sumiu_em);
});

test('repetir a mesma leitura não duplica evento', op, async () => {
  await ler([card('1', { late: true })], L('09:00'));
  await ler([card('1', { late: true })], L('09:00'));
  assert.deepEqual(await eventos(), ['ENTROU 1', 'ATRASOU 1']);
});

test('título com aspas, emoji e responsáveis com acento chegam inteiros', op, async () => {
  const title = `Troca "urgente" d'água 🦷 \\ {a,b}`;
  await ler([card('1', { title, assignees: [{ name: 'José "Zé" Conceição' }, { name: 'Ana, a gerente' }] })], L('09:00'));
  const c = await ciclo('1');
  assert.equal(c.titulo, title);
  assert.deepEqual(c.responsaveis, ['José "Zé" Conceição', 'Ana, a gerente']);
});

test('sumido confirmado como concluído fecha o ciclo com a data do Pipefy', op, async () => {
  await ler([card('1')], L('09:00'));
  await ler([], L('15:00'));
  const r = await Gravar.confirmarSumidos(Pg, { alvos: ['10'], em: L('15:00'), consultar: async () => new Map([['1', pronto('1')]]) });
  assert.deepEqual(r, { concluidos: 1, sairam: 0, pendentes: 0 });
  const c = await ciclo('1');
  assert.equal(c.situacao, 'CONCLUIDO');
  assert.equal(c.concluido_em.toISOString(), '2026-12-10T13:00:00.000Z');
  assert.equal(c.concluido_no_prazo, true);
  assert.deepEqual(await eventos(), ['ENTROU 1', 'CONCLUIU 1']);
});

test('consulta sem resposta deixa o card a confirmar, e a leitura seguinte resolve', op, async () => {
  await ler([card('1')], L('09:00'));
  await ler([], L('15:00'));
  const falhou = await Gravar.confirmarSumidos(Pg, { alvos: ['10'], em: L('15:00'), consultar: async () => new Map() });
  assert.deepEqual(falhou, { concluidos: 0, sairam: 0, pendentes: 1 });
  assert.equal((await ciclo('1')).situacao, 'ABERTO');
  await ler([], L('21:00'));
  const r = await Gravar.confirmarSumidos(Pg, { alvos: ['10'], em: L('21:00'), consultar: async () => new Map([['1', pronto('1')]]) });
  assert.equal(r.concluidos, 1);
});

test('nada sumiu: não consulta o Pipefy', op, async () => {
  await ler([card('1')], L('09:00'));
  const r = await Gravar.confirmarSumidos(Pg, { alvos: ['10'], em: L('09:00'), consultar: () => assert.fail('não devia consultar') });
  assert.deepEqual(r, { concluidos: 0, sairam: 0, pendentes: 0 });
});

test('pipe desmarcado tira os cards da conta sem marcar como concluídos; remarcado, voltam', op, async () => {
  await ler([card('1')], L('09:00'));
  await ler([card('2')], L('09:00'), '20');
  assert.equal(await Gravar.encerrarForaDoPainel(Pg, { alvos: ['10'], em: L('15:00') }), 1);
  assert.equal((await ciclo('2')).situacao, 'FORA');
  assert.equal((await ciclo('2')).concluido_em, null);
  assert.equal((await ciclo('1')).situacao, 'ABERTO');
  await ler([card('2')], L('21:00'), '20');
  assert.equal((await ciclo('2')).situacao, 'ABERTO');
  assert.deepEqual(await eventos(), ['ENTROU 1', 'ENTROU 2', 'SAIU 2', 'VOLTOU 2']);
});

test('lista de pipes vazia não encerra tudo', op, async () => {
  await ler([card('1')], L('09:00'));
  assert.equal(await Gravar.encerrarForaDoPainel(Pg, { alvos: [], em: L('15:00') }), 0);
  assert.equal((await ciclo('1')).situacao, 'ABERTO');
});

test('foto do dia bate com o ciclo, ignora o que está a confirmar e regrava limpa', op, async () => {
  const base = { setorPorUsuario: new Map([['João', 'EXPEDIÇÃO']]), nomePipe: new Map([['10', 'Trocas']]) };
  await ler([card('1', { late: true }), card('2', { assignees: [{ name: 'Ana' }] }), card('3')], L('09:00'));
  await Gravar.gravarFoto(Pg, base);
  await ler([card('1', { late: true }), card('3', { expired: true })], L('15:00'));
  await Gravar.gravarFoto(Pg, base);
  const foto = await sql('SELECT tipo, chave, abertos, no_prazo, atrasados, expirados FROM tab_painel_regua_dia ORDER BY tipo, chave');
  assert.deepEqual(foto.map(f => Object.values(f).join('|')), [
    'pessoa|João|2|0|1|1', 'pipe|10|2|0|1|1', 'setor|EXPEDIÇÃO|2|0|1|1', 'total|*|2|0|1|1'
  ]);
});
