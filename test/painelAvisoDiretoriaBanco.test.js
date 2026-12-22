// Painel da diretoria (services/painelAvisoDiretoria.js) num Postgres de verdade,
// e as rotas com a permissão 10005. A parte do banco liga só com PG_TESTE_DATABASE.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const PgTeste = require('./apoio/pgTeste');
const D = require('../services/painelAvisoDiretoria');

// ---------- período ----------
test('período: padrão das últimas 8 semanas e recusa do que não serve', () => {
  const agora = new Date('2027-01-14T12:00:00Z');
  assert.deepEqual(D.periodoValido({}, agora), { ok: true, de: '2026-11-20', ate: '2027-01-14' });
  assert.deepEqual(D.periodoValido({ de: '2027-01-01', ate: '2027-01-31' }, agora), { ok: true, de: '2027-01-01', ate: '2027-01-31' });
  assert.equal(D.periodoValido({ de: 'ontem' }, agora).ok, false);
  assert.equal(D.periodoValido({ de: '2027-02-01', ate: '2027-01-01' }, agora).ok, false);
  assert.equal(D.periodoValido({ de: '2025-01-01', ate: '2027-01-01' }, agora).ok, false);
  assert.match(D.periodoValido({ de: '2027-02-01', ate: '2027-01-01' }, agora).erro, /anterior/);
});

// ---------- rotas: permissão 10005 ----------
function resposta() {
  const r = { codigo: 200, corpo: null };
  r.status = (c) => { r.codigo = c; return r; };
  r.json = (b) => { r.corpo = b; return r; };
  return r;
}
for (const [arq, rota] of [['gerencia.aviso-gestor-diretoria', '/aviso-gestor/diretoria'], ['gerencia.aviso-gestor-diretoria-aviso', '/aviso-gestor/diretoria/aviso/:id']]) {
  test(`${rota}: sem a permissão 10005 a API responde 403`, async () => {
    let pediu = null;
    let tem = false;
    const app = { services: { Pg: { connectAndQuery: async (sql, p) => { pediu = p; return tem ? [{ '?column?': 1 }] : []; } } } };
    const r = require(`../resources/gerencia/${arq}`)(app);
    assert.equal(r.verb, 'get');
    assert.equal(r.route, rota);
    assert.ok(!r.anonymous);
    const [mw] = r.middlewares;
    const res = resposta();
    let passou = false;
    await mw({ user: [{ ID: 7 }] }, res, () => { passou = true; });
    assert.equal(res.codigo, 403);
    assert.equal(passou, false);
    assert.equal(pediu.p0, 10005);
    tem = true;
    await mw({ user: [{ ID: 7 }] }, resposta(), () => { passou = true; });
    assert.equal(passou, true);
    const anon = resposta();
    await mw({}, anon, () => {});
    assert.equal(anon.codigo, 401);
  });
}

test('/aviso-gestor/diretoria: período inválido responde 400 sem ir ao banco', async () => {
  const app = { services: { Pg: { connectAndQuery: async () => { throw new Error('não era para consultar'); } } } };
  const r = require('../resources/gerencia/gerencia.aviso-gestor-diretoria')(app);
  const res = resposta();
  await r.handler({ query: { de: '2027-02-01', ate: '2027-01-01' } }, res);
  assert.equal(res.codigo, 400);
  assert.match(res.corpo.message, /anterior/);
});

// ---------- banco ----------
const MIGRATIONS = ['97-painel-config.sql', '142-painel-pipefy-espelho.sql', '146-painel-gestores-pipefy.sql',
  '161-painel-regua.sql', '162-painel-aviso-gestor.sql'];
let Pg;
const sql = (q, p) => Pg.pool.query(q, p).then(r => r.rows);
const op = { skip: PgTeste.pular };
const AGORA = new Date('2027-01-14T12:00:00Z');   // quinta 14/01, depois do lembrete de quarta

if (PgTeste.ligado) {
  before(async () => {
    Pg = await PgTeste.abrir('t_aviso_diretoria', MIGRATIONS);
    await sql(`INSERT INTO tab_painel_setor (nome, ordem) VALUES ('EXP', 90), ('FIN', 91), ('SAC', 92) ON CONFLICT (nome) DO NOTHING`);
    const id = async (n) => (await sql(`SELECT id FROM tab_painel_setor WHERE nome = $1`, [n]))[0].id;
    const [exp, fin, sac] = [await id('EXP'), await id('FIN'), await id('SAC')];
    await sql(`INSERT INTO tab_painel_usuario_setor (usuario_nome, setor_id) VALUES ('João', $1), ('Pedro', $2), ('Lia', $3)`, [exp, fin, sac]);
    await sql(`INSERT INTO tab_painel_gestor (record_id, nome, whatsapp, no_pipefy) VALUES
      ('g1', 'ANA LIMA', '5517999990001', TRUE), ('g2', 'BIA REIS', '5517999990002', TRUE), ('g3', 'CAIO DIAS', '5517999990003', TRUE)`);
    await sql(`INSERT INTO tab_painel_setor_gestor (setor_id, gestor_id) VALUES ($1, 'g1'), ($2, 'g2'), ($2, 'g3')`, [exp, fin]);
    await sql(`INSERT INTO tab_painel_pipefy_pipe (pipe_id, nome, cards_em) VALUES ('10', 'Trocas', '2027-01-14T09:00:00Z')`);
    await sql(`INSERT INTO tab_painel_pipefy_sync (origem, completa, inicio, fim, requisicoes) VALUES ('CRON', TRUE, '2027-01-14T09:00:00Z', '2027-01-14T09:02:00Z', 19)`);
    const card = (id, resp, o = {}) => sql(`
      INSERT INTO tab_painel_card_ciclo (card_id, pipe_id, titulo, fase_id, responsaveis, criado_em, situacao, atrasado, expirado, visto_em)
      VALUES ($1, '10', $2, 'f1', $3, '2027-01-05T12:00:00Z', 'ABERTO', $4, $5, NOW())`, [id, `Card ${id}`, resp, !!o.atrasado, !!o.expirado]);
    await card('101', ['João'], { expirado: true });
    await card('102', ['João', 'Pedro'], { atrasado: true });
    await card('103', ['Lia']);
    await card('104', []);

    const aviso = (o) => sql(`
      INSERT INTO tab_painel_aviso (id, ciclo, tipo, gestor_id, gestor_nome, setores, token, teste, dados, status, enviado_em, aberto_em, aberturas, ciencia_em, ciencia_tipo)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'ENVIADO', $10, $11, $12, $13, $14)`,
    [o.id, o.ciclo, o.tipo || 'SEMANAL', o.g, o.nome, o.setores, `token-diretoria-${o.id}-xxxxxxxxxx`, !!o.teste,
      JSON.stringify({ tipo: o.tipo || 'SEMANAL', lidoEm: '2027-01-11T09:00:00Z', total: { abertos: 3 }, setores: [], cards: [{ cardId: 'x' }], avisos: [] }),
      o.enviado, o.aberto || null, o.aberturas || 0, o.ciencia || null, o.ciencia ? 'COMPLETA' : null]);
    await aviso({ id: 1, ciclo: '2027-01-04', tipo: 'FECHAMENTO', g: 'g1', nome: 'ANA LIMA', setores: ['EXP'], enviado: '2027-01-04T11:05:00Z',
      aberto: '2027-01-04T12:00:00Z', aberturas: 2, ciencia: '2027-01-04T15:05:00Z' });
    await aviso({ id: 2, ciclo: '2027-01-11', g: 'g1', nome: 'ANA LIMA', setores: ['EXP'], enviado: '2027-01-11T11:05:00Z' });
    await aviso({ id: 3, ciclo: '2027-01-11', g: 'g2', nome: 'BIA REIS', setores: ['FIN'], enviado: '2027-01-11T11:05:00Z',
      aberto: '2027-01-11T12:00:00Z', aberturas: 1, ciencia: '2027-01-11T13:05:00Z' });
    await aviso({ id: 4, ciclo: '2027-01-11', g: 'g3', nome: 'CAIO DIAS', setores: ['FIN'], enviado: '2027-01-13T11:05:00Z' });   // reenviado na quarta
    await aviso({ id: 5, ciclo: '2027-01-12', g: 'g1', nome: 'ANA LIMA', setores: ['EXP'], enviado: '2027-01-12T14:00:00Z', teste: true,
      aberto: '2027-01-12T14:10:00Z', aberturas: 1 });
    await sql(`SELECT setval('tab_painel_aviso_id_seq', 10)`);

    const cartao = (aviso, id, setor, situacao, ordem) => sql(`
      INSERT INTO tab_painel_aviso_card (aviso_id, card_id, pipe_id, titulo, setor, situacao, dias, fase_id, responsaveis, ordem)
      VALUES ($1, $2, '10', $3, $4, $5, 6, 'f1', '{João}', $6)`, [aviso, id, `Card ${id}`, setor, situacao, ordem]);
    await cartao(1, '90', 'EXP', 'EXPIRADO', 1);
    await cartao(2, '101', 'EXP', 'EXPIRADO', 1);
    await cartao(2, '102', 'EXP', 'ATRASADO', 2);
    await cartao(5, '101', 'EXP', 'EXPIRADO', 1);

    const prom = (aviso, ciclo, card, g, nome, status, o = {}) => sql(`
      INSERT INTO tab_painel_aviso_promessa (aviso_id, ciclo, teste, card_id, pipe_id, gestor_id, gestor_nome, setor, acao, prazo, status)
      VALUES ($1, $2, $3, $4, '10', $5, $6, $7, 'COBRAR', '2027-01-18', $8)`, [aviso, ciclo, !!o.teste, card, g, nome, o.setor || 'EXP', status]);
    await prom(1, '2027-01-04', '90', 'g1', 'ANA LIMA', 'ANDOU');
    await prom(1, '2027-01-04', '91', 'g1', 'ANA LIMA', 'VENCEU');
    await prom(1, '2027-01-04', '92', 'g1', 'ANA LIMA', 'CANCELADA');
    await prom(3, '2027-01-11', '102', 'g2', 'BIA REIS', 'ABERTA', { setor: 'FIN' });
    await prom(5, '2027-01-12', '101', 'g1', 'ANA LIMA', 'ANDOU', { teste: true });
  });
  after(async () => { await Pg.pool.end(); });
}

const PER = { de: '2027-01-01', ate: '2027-01-14', agora: AGORA };

test('painel: uma linha por gestor, pendente primeiro, números do período', op, async () => {
  const r = await D.carregarDiretoria(Pg, PER);
  assert.deepEqual(r.periodo, { de: '2027-01-01', ate: '2027-01-14' });
  assert.deepEqual(r.semanas, ['2027-01-04', '2027-01-11']);
  assert.deepEqual(r.gestores.map(l => [l.gestorId, l.ultimoEstado]), [['g1', 'PENDENTE'], ['g3', 'AGUARDANDO'], ['g2', 'CIENTE']]);
  const [ana, , bia] = r.gestores;
  assert.deepEqual([ana.avisos.length, ana.enviados, ana.abriram, ana.ciencias, ana.horasAteCiencia], [2, 2, 1, 1, 4]);
  assert.deepEqual([ana.assumidos, ana.andaramNoPrazo, ana.venceram], [2, 1, 1]);   // a cancelada fica fora; o teste também
  assert.deepEqual([bia.assumidos, bia.aindaNoPrazo], [1, 1]);
  assert.deepEqual(ana.semanas.map(s => s.estado), ['CIENTE', 'PENDENTE']);
  assert.equal(r.avisosAtivos, false);
  assert.equal(r.ultimaLeitura, '2027-01-14T09:00:00.000Z');
});

test('painel: selo "conferir número" ignora aviso enviado há menos de 48 h', op, async () => {
  const caio = (r) => r.gestores.find(l => l.gestorId === 'g3');
  assert.equal(caio(await D.carregarDiretoria(Pg, PER)).conferirNumero, false);
  assert.equal(caio(await D.carregarDiretoria(Pg, { ...PER, agora: new Date('2027-01-16T12:00:00Z') })).conferirNumero, true);
  const ana = (await D.carregarDiretoria(Pg, PER)).gestores.find(l => l.gestorId === 'g1');
  assert.equal(ana.conferirNumero, false);
});

test('painel: o modo teste mostra só os avisos de teste', op, async () => {
  const r = await D.carregarDiretoria(Pg, { ...PER, teste: true });
  assert.equal(r.teste, true);
  assert.deepEqual(r.semanas, ['2027-01-12']);
  assert.deepEqual(r.gestores.map(l => [l.gestorId, l.avisos.length, l.assumidos, l.andaramNoPrazo]), [['g1', 1, 1, 1]]);
});

test('painel: período sem aviso volta vazio, com o quadro sem gestor', op, async () => {
  const r = await D.carregarDiretoria(Pg, { de: '2026-12-01', ate: '2026-12-31', agora: AGORA });
  assert.deepEqual([r.semanas, r.gestores], [[], []]);
  assert.deepEqual(r.semGestor.contagem, { semResponsavel: 1, responsavelSemSetor: 0, setorSemGestor: 1, repasseSemGestor: 0 });
  assert.deepEqual(r.semGestor.cards.map(c => c.cardId), ['103', '104']);
  assert.equal(r.semGestor.cards[0].pipe, 'Trocas');
});

test('aviso como o gestor viu: não conta abertura e traz o que foi registrado', op, async () => {
  const r = await D.avisoDaDiretoria(Pg, 2, AGORA);
  assert.equal(r.aviso.gestorNome, 'ANA LIMA');
  assert.equal(r.aviso.gestor, 'Ana');
  assert.equal(r.aviso.estado, 'PENDENTE');
  assert.equal(r.aviso.dados.cards, undefined);
  assert.equal(r.aviso.dados.total.abertos, 3);
  assert.deepEqual(r.cards.map(c => [c.cardId, c.situacao, c.assumidoPor, c.promessa && c.promessa.status]),
    [['101', 'EXPIRADO', null, null], ['102', 'ATRASADO', 'BIA REIS', 'ABERTA']]);
  const [{ aberturas }] = await sql(`SELECT aberturas FROM tab_painel_aviso WHERE id = 2`);
  assert.equal(aberturas, 0);

  const antigo = await D.avisoDaDiretoria(Pg, 1, AGORA);
  assert.deepEqual(antigo.cards.map(c => [c.cardId, c.assumidoPor, c.promessa.acao, c.promessa.prazo, c.promessa.status, c.promessa.propria]),
    [['90', null, 'COBRAR', '2027-01-18', 'ANDOU', true]]);
  assert.equal(antigo.aviso.ciencia.tipo, 'COMPLETA');

  const teste = await D.avisoDaDiretoria(Pg, 5, AGORA);
  assert.equal(teste.aviso.teste, true);
  assert.equal(teste.cards[0].promessa.status, 'ANDOU');
  assert.equal(await D.avisoDaDiretoria(Pg, 999, AGORA), null);
  assert.equal(await D.avisoDaDiretoria(Pg, 'abc', AGORA), null);
});

test('aviso como o gestor viu: o dia em que o card andou é o de Brasília', op, async () => {
  await sql(`UPDATE tab_painel_aviso_promessa SET resolvida_em = '2027-01-08T01:30:00Z' WHERE aviso_id = 1 AND card_id = '90'`);   // 07/01 22h30
  const r = await D.avisoDaDiretoria(Pg, 1, AGORA);
  assert.equal(r.cards[0].promessa.resolvidaDia, '2027-01-07');
});

test('painel: card repassado a setor sem gestor aparece no quadro sem gestor', op, async () => {
  await sql(`INSERT INTO tab_painel_card_ciclo (card_id, pipe_id, titulo, fase_id, responsaveis, criado_em, situacao, atrasado, visto_em)
    VALUES ('105', '10', 'Card 105', 'f1', '{Pedro}', '2027-01-05T12:00:00Z', 'ABERTO', TRUE, NOW())`);
  await sql(`INSERT INTO tab_painel_aviso_promessa (aviso_id, ciclo, card_id, pipe_id, gestor_id, gestor_nome, setor, acao, setor_destino, status)
    VALUES (3, '2027-01-11', '105', '10', 'g2', 'BIA REIS', 'FIN', 'REPASSAR', 'SAC', 'REPASSADA')`);
  try {
    const r = await D.carregarDiretoria(Pg, PER);
    const c = r.semGestor.cards.find(x => x.cardId === '105');
    assert.deepEqual([c && c.motivo, c && c.repassadoPor, c && c.setores], ['REPASSE_SEM_GESTOR', 'BIA REIS', ['SAC']]);
    assert.equal(r.semGestor.contagem.repasseSemGestor, 1);
  } finally {
    await sql(`DELETE FROM tab_painel_aviso_promessa WHERE card_id = '105'`);
    await sql(`DELETE FROM tab_painel_card_ciclo WHERE card_id = '105'`);
  }
});
