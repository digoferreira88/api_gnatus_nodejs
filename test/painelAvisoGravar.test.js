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

// ---------- cenário: 2 setores, 4 gestores, cards abertos ----------
let G;
const SEG = new Date('2027-01-11T11:05:00Z');   // segunda 11/01, 08h05 de Brasília
const TPL = { semanal: '1847533623237397', fechamento: '1160384716897492', lembrete: '1103291726065522' };

function suriFalso(falhar = new Set()) {
  const chamadas = [];
  const enviar = async (m) => { chamadas.push(m); return falhar.has(m.phone) ? { ok: false, erro: 'numero invalido' } : { ok: true }; };
  return { chamadas, enviar };
}
const config = (chave, valor) => sql(`
  INSERT INTO tab_painel_aviso_config (chave, valor) VALUES ($1, $2::jsonb)
  ON CONFLICT (chave) DO UPDATE SET valor = EXCLUDED.valor`, [chave, JSON.stringify(valor)]);
const leitura = (inicio, erros = []) => sql(`
  INSERT INTO tab_painel_pipefy_sync (origem, completa, inicio, fim, requisicoes, pipes_com_erro)
  VALUES ('CRON', TRUE, $1, $1::timestamptz + interval '2 minutes', 19, $2)`, [inicio, erros]);
let seqCard = 1000;
async function card(extra = {}) {
  const c = { card_id: String(++seqCard), pipe_id: '10', titulo: `Card ${seqCard}`, fase: 'Triagem', fase_id: 'f1', responsaveis: ['João'],
    criado_em: '2027-01-05T12:00:00Z', situacao: 'ABERTO', atrasado: false, expirado: false, vencimento: null, ...extra };
  await sql(`INSERT INTO tab_painel_card_ciclo (card_id, pipe_id, titulo, fase, fase_id, responsaveis, criado_em, situacao, atrasado, expirado, vencimento, visto_em)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11, NOW())`,
    [c.card_id, c.pipe_id, c.titulo, c.fase, c.fase_id, c.responsaveis, c.criado_em, c.situacao, c.atrasado, c.expirado, c.vencimento]);
  return c;
}
const avisos = () => sql(`SELECT * FROM tab_painel_aviso WHERE NOT teste ORDER BY gestor_id`);

async function cenario() {
  await sql(`TRUNCATE tab_painel_aviso, tab_painel_aviso_card, tab_painel_aviso_promessa, tab_painel_card_ciclo, tab_painel_card_evento,
    tab_painel_regua_dia, tab_painel_pipefy_sync, tab_painel_pipefy_pipe, tab_painel_setor_gestor, tab_painel_gestor, tab_painel_usuario_setor RESTART IDENTITY CASCADE`);
  await sql(`DELETE FROM tab_painel_aviso_config WHERE chave NOT IN ('reguaInicio','avisoAtivo','avisoDia','avisoHora','primeiroEnvio','feriados','templates')`);
  await config('avisoAtivo', true);
  await config('primeiroEnvio', '2027-01-04');
  await sql(`INSERT INTO tab_painel_setor (nome, ordem) VALUES ('EXP', 90), ('FIN', 91) ON CONFLICT (nome) DO NOTHING`);
  const [exp] = await sql(`SELECT id FROM tab_painel_setor WHERE nome = 'EXP'`);
  const [fin] = await sql(`SELECT id FROM tab_painel_setor WHERE nome = 'FIN'`);
  await sql(`INSERT INTO tab_painel_usuario_setor (usuario_nome, setor_id) VALUES ('João', $1), ('Maria', $1), ('Pedro', $2)`, [exp.id, fin.id]);
  await sql(`INSERT INTO tab_painel_gestor (record_id, nome, whatsapp, no_pipefy) VALUES
    ('g1', 'ANA LIMA', '5517999990001', TRUE), ('g2', 'BIA REIS', '5517999990002', TRUE),
    ('g3', 'CAIO DIAS', NULL, TRUE), ('g4', 'DUDA ALVES', '5517999990004', FALSE)`);
  await sql(`INSERT INTO tab_painel_setor_gestor (setor_id, gestor_id) VALUES ($1,'g1'), ($1,'g2'), ($2,'g2'), ($2,'g3'), ($2,'g4')`, [exp.id, fin.id]);
  await sql(`INSERT INTO tab_painel_pipefy_pipe (pipe_id, nome, cards_em) VALUES ('10', 'Trocas', '2027-01-11T09:00:00Z'), ('20', 'Contas', '2027-01-08T21:00:00Z')`);
  return { exp: exp.id, fin: fin.id };
}

if (PgTeste.ligado) before(async () => { G = require('../services/painelAvisoGravar'); });

test('desligado: o job não cria nem envia nada', op, async () => {
  await cenario();
  await config('avisoAtivo', false);
  await leitura('2027-01-11T09:00:00Z');
  await card({ expirado: true });
  const s = suriFalso();
  assert.deepEqual(await G.executar({ services: { Pg } }, SEG, { enviar: s.enviar }), { desligado: true });
  assert.equal((await avisos()).length, 0);
  assert.equal(s.chamadas.length, 0);
});

test('no dia: um aviso por gestor ativo; sem WhatsApp fica registrado; rodar de novo não repete', op, async () => {
  await cenario();
  await leitura('2027-01-11T09:00:00Z');
  await card({ expirado: true, vencimento: '2027-01-06T12:00:00Z' });
  await card({ responsaveis: ['Pedro'], atrasado: true, pipe_id: '20' });
  const s = suriFalso();
  const app = { services: { Pg } };
  await G.executar(app, SEG, { enviar: s.enviar });
  const av = await avisos();
  assert.deepEqual(av.map(a => [a.gestor_id, a.status, a.tipo]), [
    ['g1', 'ENVIADO', 'FECHAMENTO'], ['g2', 'ENVIADO', 'FECHAMENTO'], ['g3', 'SEM_WHATSAPP', 'FECHAMENTO']]);   // 1º aviso de todos fecha dezembro
  assert.equal(s.chamadas.length, 2);
  assert.equal(s.chamadas[0].templateId, TPL.fechamento);
  assert.equal(s.chamadas[0].parameters.length, 7);
  assert.deepEqual(s.chamadas[0].parameters.slice(0, 3), ['Ana', 'dezembro', 'EXP']);
  assert.match(s.chamadas[0].parameters[6], /\/aviso\/[A-Za-z0-9_-]{20,}$/);
  assert.deepEqual(av[1].setores, ['EXP', 'FIN']);
  const cards = await sql(`SELECT c.card_id FROM tab_painel_aviso_card c JOIN tab_painel_aviso a ON a.id = c.aviso_id WHERE a.gestor_id = 'g2' ORDER BY ordem`);
  assert.equal(cards.length, 2);

  await G.executar(app, new Date('2027-01-11T12:20:00Z'), { enviar: s.enviar });
  assert.equal((await avisos()).length, 3);
  assert.equal(s.chamadas.length, 2);
});

test('segunda semana: aviso semanal com 6 parâmetros', op, async () => {
  await cenario();
  await sql(`INSERT INTO tab_painel_aviso (ciclo, tipo, gestor_id, gestor_nome, token, dados, status) VALUES ('2027-01-04','FECHAMENTO','g1','ANA LIMA','antigo-g1','{}','ENVIADO')`);
  await leitura('2027-01-11T09:00:00Z');
  await card({ atrasado: true });
  const s = suriFalso();
  await G.executar({ services: { Pg } }, SEG, { enviar: s.enviar });
  const da = s.chamadas.find(c => c.phone === '5517999990001');
  assert.equal(da.templateId, TPL.semanal);
  assert.deepEqual(da.parameters.slice(0, 5), ['Ana', 'EXP', '1', '1', '0']);
});

test('Suri recusou: o aviso fica com o erro, sem nova tentativa sozinha', op, async () => {
  await cenario();
  await leitura('2027-01-11T09:00:00Z');
  const s = suriFalso(new Set(['5517999990001']));
  await G.executar({ services: { Pg } }, SEG, { enviar: s.enviar });
  await G.executar({ services: { Pg } }, new Date('2027-01-11T12:20:00Z'), { enviar: s.enviar });
  const [g1] = await avisos();
  assert.deepEqual([g1.status, g1.erro, g1.tentativas], ['ERRO', 'numero invalido', 1]);
  assert.equal(s.chamadas.filter(c => c.phone === '5517999990001').length, 1);
});

test('sem leitura do dia não envia; depois das 19h avisa a TI uma vez', op, async () => {
  await cenario();
  await leitura('2027-01-08T21:00:00Z');   // sexta
  const s = suriFalso();
  const ti = [];
  const deps = { enviar: s.enviar, avisarTi: async (m) => { ti.push(m); } };
  await G.executar({ services: { Pg } }, SEG, deps);
  assert.equal((await avisos()).length, 0);
  await G.executar({ services: { Pg } }, new Date('2027-01-11T22:05:00Z'), deps);
  await G.executar({ services: { Pg } }, new Date('2027-01-11T22:20:00Z'), deps);
  assert.equal(ti.length, 1);
  assert.match(ti[0].assunto, /11\/01/);
});

test('processo com erro antes das 12h: espera só quem tem card nele; depois sai com o aviso do processo', op, async () => {
  await cenario();
  await leitura('2027-01-11T09:00:00Z', ['Contas']);
  await card({ atrasado: true });                                         // EXP, pipe 10 (ok)
  const contas = await card({ responsaveis: ['Pedro'], expirado: true, pipe_id: '20' });   // FIN, pipe 20 (erro)
  const s = suriFalso();
  await G.executar({ services: { Pg } }, SEG, { enviar: s.enviar });
  assert.deepEqual((await avisos()).map(a => a.gestor_id), ['g1']);   // g2 e g3 têm FIN

  await leitura('2027-01-11T15:00:00Z', ['Contas']);   // 12h, ainda com erro
  await G.executar({ services: { Pg } }, new Date('2027-01-11T15:20:00Z'), { enviar: s.enviar });
  const g2 = (await avisos()).find(a => a.gestor_id === 'g2');
  assert.ok(g2);
  assert.deepEqual(g2.dados.avisos, ['processo Contas com dados de 08/01']);
  const lista = await sql(`SELECT card_id FROM tab_painel_aviso_card WHERE aviso_id = $1`, [g2.id]);
  assert.ok(!lista.some(c => c.card_id === contas.card_id));
});

test('processo com erro e a leitura das 12h não veio: a partir das 13h sai com o aviso do processo, sem perder a semana', op, async () => {
  await cenario();
  await leitura('2027-01-11T09:00:00Z', ['Contas']);
  await card({ atrasado: true });
  const contas = await card({ responsaveis: ['Pedro'], expirado: true, pipe_id: '20' });
  const s = suriFalso();
  await G.executar({ services: { Pg } }, new Date('2027-01-11T15:50:00Z'), { enviar: s.enviar });   // 12h50, sem leitura das 12h
  assert.deepEqual((await avisos()).map(a => a.gestor_id), ['g1']);
  await G.executar({ services: { Pg } }, new Date('2027-01-11T16:05:00Z'), { enviar: s.enviar });   // 13h05
  const g2 = (await avisos()).find(a => a.gestor_id === 'g2');
  assert.ok(g2, 'g2 recebe mesmo sem a leitura das 12h');
  assert.deepEqual(g2.dados.avisos, ['processo Contas com dados de 08/01']);
  const lista = await sql(`SELECT card_id FROM tab_painel_aviso_card WHERE aviso_id = $1`, [g2.id]);
  assert.ok(!lista.some(c => c.card_id === contas.card_id));
});

test('lembrete: só no dia, só sem ciência, uma vez', op, async () => {
  await cenario();
  await leitura('2027-01-11T09:00:00Z');
  const s = suriFalso();
  const app = { services: { Pg } };
  await G.executar(app, SEG, { enviar: s.enviar });
  await sql(`UPDATE tab_painel_aviso SET ciencia_em = NOW(), ciencia_tipo = 'SEM_CARDS' WHERE gestor_id = 'g2'`);
  const antes = s.chamadas.length;
  await G.executar(app, new Date('2027-01-12T11:05:00Z'), { enviar: s.enviar });   // terça: nada
  assert.equal(s.chamadas.length, antes);
  await G.executar(app, new Date('2027-01-13T11:05:00Z'), { enviar: s.enviar });   // quarta
  await G.executar(app, new Date('2027-01-13T11:20:00Z'), { enviar: s.enviar });
  const lembretes = s.chamadas.slice(antes);
  assert.deepEqual(lembretes.map(c => [c.phone, c.templateId]), [['5517999990001', TPL.lembrete]]);
  assert.deepEqual(lembretes[0].parameters.slice(0, 3), ['Ana', '11/01', 'EXP']);
});

test('promessa anda com a mudança de fase e, vencida, volta à lista com "prometido para"', op, async () => {
  await cenario();
  const andou = await card({ atrasado: true });
  const parado = await card({ atrasado: true });
  await sql(`INSERT INTO tab_painel_aviso (ciclo, tipo, gestor_id, gestor_nome, token, dados, status) VALUES ('2027-01-04','FECHAMENTO','g1','ANA LIMA','antigo-g1','{}','ENVIADO')`);
  for (const c of [andou, parado]) {
    await sql(`INSERT INTO tab_painel_aviso_promessa (aviso_id, ciclo, card_id, pipe_id, gestor_id, gestor_nome, setor, acao, prazo, criado_em)
      VALUES (1, '2027-01-04', $1, '10', 'g1', 'ANA LIMA', 'EXP', 'COBRAR', '2027-01-08', '2027-01-04T14:00:00Z')`, [c.card_id]);
  }
  await sql(`INSERT INTO tab_painel_card_evento (card_id, pipe_id, tipo, em, de, para, responsaveis)
    VALUES ($1, '10', 'MUDOU_FASE', '2027-01-06T15:00:00Z', '"Triagem"', '"Envio"', '{João}')`, [andou.card_id]);
  await leitura('2027-01-11T09:00:00Z');
  await G.executar({ services: { Pg } }, SEG, { enviar: suriFalso().enviar });
  const st = await sql(`SELECT card_id, status FROM tab_painel_aviso_promessa ORDER BY id`);
  assert.deepEqual(st.map(p => p.status), ['ANDOU', 'VENCEU']);
  const [g1] = await sql(`SELECT c.card_id, c.prometido_para FROM tab_painel_aviso_card c JOIN tab_painel_aviso a ON a.id = c.aviso_id
    WHERE a.gestor_id = 'g1' AND a.ciclo = '2027-01-11' ORDER BY c.ordem`);
  assert.deepEqual([g1.card_id, A_dia(g1.prometido_para)], [parado.card_id, '2027-01-08']);
  const [aviso] = await sql(`SELECT dados FROM tab_painel_aviso WHERE gestor_id = 'g1' AND ciclo = '2027-01-11'`);
  assert.deepEqual(aviso.dados.assumiu, { total: 2, andaram: 1, comAtraso: 0, noPrazo: 0, venceram: 1, repassados: 0 });
});
const A_dia = (d) => (d instanceof Date ? new Date(d.getTime() - d.getTimezoneOffset() * 6e4).toISOString().slice(0, 10) : String(d).slice(0, 10));

// ---------- página do gestor e ciência ----------
const TER = new Date('2027-01-12T13:00:00Z');   // terça 10h
async function enviarSegunda(cards) {
  await leitura('2027-01-11T09:00:00Z');
  const s = suriFalso();
  await G.executar({ services: { Pg } }, SEG, { enviar: s.enviar });
  return Object.fromEntries((await avisos()).map(a => [a.gestor_id, a]));
}

test('página: card que mudou de fase depois do envio aparece resolvido; abertura é contada', op, async () => {
  await cenario();
  const andou = await card({ expirado: true, vencimento: '2027-01-02T12:00:00Z' });
  const parado = await card({ atrasado: true });
  const { g1 } = await enviarSegunda();
  await sql(`UPDATE tab_painel_card_ciclo SET fase_id = 'f2', fase = 'Envio' WHERE card_id = $1`, [andou.card_id]);
  const p = await G.carregarPagina(Pg, g1.token, TER);
  assert.equal(p.estado, 'ATUAL');
  assert.deepEqual(p.cards.map(c => [c.cardId, c.estado]), [[andou.card_id, 'RESOLVIDO'], [parado.card_id, 'PENDENTE']]);
  assert.equal(p.aviso.gestor, 'Ana');
  assert.equal(p.aviso.dados.total.abertos, 2);
  assert.ok(!('whatsapp' in p.aviso) && !('token' in p.aviso));
  assert.ok(p.setoresRepasse.includes('FIN') && !p.setoresRepasse.includes('EXP'));
  await G.carregarPagina(Pg, g1.token, TER);
  const [a] = await sql(`SELECT aberturas, aberto_em FROM tab_painel_aviso WHERE id = $1`, [g1.id]);
  assert.equal(a.aberturas, 2);
  assert.equal((await G.carregarPagina(Pg, 'nao-existe-token-xxxxxxxx', TER)).estado, 'INVALIDO');
});

test('ciência: recusada sem ação; aceita grava as promessas; depois não muda mais', op, async () => {
  await cenario();
  const c1 = await card({ expirado: true }), c2 = await card({ atrasado: true });
  const { g1 } = await enviarSegunda();
  const r0 = await G.registrarCiencia(Pg, g1.token, [{ cardId: c1.card_id, acao: 'COBRAR', prazo: '2027-01-19' }], TER);
  assert.equal(r0.status, 400);
  const ok = await G.registrarCiencia(Pg, g1.token, [
    { cardId: c1.card_id, acao: 'COBRAR', prazo: '2027-01-19', obs: 'cobrar a transportadora' },
    { cardId: c2.card_id, acao: 'REPASSAR', setorDestino: 'FIN' }], TER);
  assert.deepEqual([ok.status, ok.tipo], [200, 'COMPLETA']);
  const ps = await sql(`SELECT card_id, acao, status, setor_destino, gestor_id FROM tab_painel_aviso_promessa ORDER BY id`);
  assert.deepEqual(ps.map(p => [p.acao, p.status, p.setor_destino]), [['COBRAR', 'ABERTA', null], ['REPASSAR', 'REPASSADA', 'FIN']]);
  const de_novo = await G.registrarCiencia(Pg, g1.token, [], TER);
  assert.equal(de_novo.status, 409);
  const pagina = await G.carregarPagina(Pg, g1.token, TER);
  assert.equal(pagina.aviso.ciencia.tipo, 'COMPLETA');
  assert.equal(pagina.cards[0].promessa.acao, 'COBRAR');
});

test('repasse só para área com gestor ativo (senão o card some de todas as listas)', op, async () => {
  await cenario();
  await sql(`INSERT INTO tab_painel_setor (nome, ordem) VALUES ('COMPRAS', 92) ON CONFLICT (nome) DO NOTHING`);   // sem gestor
  const c1 = await card({ atrasado: true });
  const { g1 } = await enviarSegunda();
  const pagina = await G.carregarPagina(Pg, g1.token, TER);
  assert.ok(pagina.setoresRepasse.includes('FIN'));
  assert.ok(!pagina.setoresRepasse.includes('COMPRAS'));
  const r = await G.registrarCiencia(Pg, g1.token, [{ cardId: c1.card_id, acao: 'REPASSAR', setorDestino: 'COMPRAS' }], TER);
  assert.equal(r.status, 400);
  assert.equal((await sql(`SELECT 1 FROM tab_painel_aviso_promessa`)).length, 0);
});

test('card concluído antes da ciência (a leitura ainda não tinha visto): a promessa sai neutra', op, async () => {
  await cenario();
  const c1 = await card({ atrasado: true });
  const { g1 } = await enviarSegunda();
  const ok = await G.registrarCiencia(Pg, g1.token, [{ cardId: c1.card_id, acao: 'COBRAR', prazo: '2027-01-15' }], TER);
  assert.equal(ok.ok, true);
  // a leitura das 12h de terça grava a conclusão com a hora real do Pipefy: 09h, antes da ciência das 10h
  await sql(`INSERT INTO tab_painel_card_evento (card_id, pipe_id, tipo, em, responsaveis) VALUES ($1, '10', 'CONCLUIU', '2027-01-12T12:00:00Z', '{João}')`, [c1.card_id]);
  await sql(`UPDATE tab_painel_card_ciclo SET situacao = 'CONCLUIDO' WHERE card_id = $1`, [c1.card_id]);
  await G.atualizarPromessas(Pg, new Date('2027-01-20T12:00:00Z'));
  const [p] = await sql(`SELECT status, motivo FROM tab_painel_aviso_promessa WHERE card_id = $1`, [c1.card_id]);
  assert.deepEqual([p.status, p.motivo], ['CANCELADA', 'RESOLVIDO_ANTES_DA_CIENCIA']);
});

test('dois gestores do mesmo setor: o primeiro assume, o segundo fica "sem cards próprios"', op, async () => {
  await cenario();
  const c1 = await card({ expirado: true });
  const { g1, g2 } = await enviarSegunda();
  await G.registrarCiencia(Pg, g1.token, [{ cardId: c1.card_id, acao: 'REDISTRIBUIR', prazo: '2027-01-15' }], TER);
  const p2 = await G.carregarPagina(Pg, g2.token, TER);
  assert.deepEqual(p2.cards.map(c => [c.estado, c.assumidoPor]), [['ASSUMIDO', 'ANA LIMA']]);
  const r2 = await G.registrarCiencia(Pg, g2.token, [{ cardId: c1.card_id, acao: 'COBRAR', prazo: '2027-01-15' }], TER);
  assert.deepEqual([r2.status, r2.tipo], [200, 'SEM_CARDS_PROPRIOS']);
  assert.equal((await sql(`SELECT 1 FROM tab_painel_aviso_promessa`)).length, 1);
});

test('aviso seguinte do mesmo gestor deixa o anterior substituído; o repasse chega ao setor de destino', op, async () => {
  await cenario();
  const c1 = await card({ atrasado: true });
  const { g1 } = await enviarSegunda();
  await G.registrarCiencia(Pg, g1.token, [{ cardId: c1.card_id, acao: 'REPASSAR', setorDestino: 'FIN' }], TER);
  await sql(`UPDATE tab_painel_card_ciclo SET atrasado = FALSE WHERE card_id = $1`, [c1.card_id]);   // voltou ao prazo
  await leitura('2027-01-18T09:00:00Z');
  await G.executar({ services: { Pg } }, new Date('2027-01-18T11:05:00Z'), { enviar: suriFalso().enviar });
  const velho = await G.carregarPagina(Pg, g1.token, new Date('2027-01-18T12:00:00Z'));
  assert.equal(velho.estado, 'SUBSTITUIDO');
  assert.equal(velho.aviso, undefined);
  const [g3] = await sql(`SELECT c.card_id, c.repassado_por, c.situacao FROM tab_painel_aviso_card c JOIN tab_painel_aviso a ON a.id = c.aviso_id
    WHERE a.gestor_id = 'g3' AND a.ciclo = '2027-01-18'`);
  assert.deepEqual([g3.card_id, g3.repassado_por, g3.situacao], [c1.card_id, 'ANA LIMA', 'NO_PRAZO']);
  const [p] = await sql(`SELECT status FROM tab_painel_aviso_promessa WHERE acao = 'REPASSAR'`);
  assert.equal(p.status, 'ATENDIDA');
  const g1novo = (await sql(`SELECT c.card_id FROM tab_painel_aviso_card c JOIN tab_painel_aviso a ON a.id = c.aviso_id
    WHERE a.gestor_id = 'g1' AND a.ciclo = '2027-01-18'`));
  assert.equal(g1novo.length, 0);   // repassado: sai da lista de quem repassou
});

test('enviar teste: vai para o número informado, não ocupa o aviso real e a ciência dele não conta', op, async () => {
  await cenario();
  const c1 = await card({ expirado: true });
  await leitura('2027-01-08T21:00:00Z');
  const s = suriFalso();
  const t = await G.enviarTeste(Pg, { gestorId: 'g1', telefone: '(17) 99999-0009', tipo: 'SEMANAL', enviar: s.enviar, agora: TER });
  assert.equal(t.ok, true);
  assert.match(t.link, /\/aviso\//);
  assert.deepEqual([s.chamadas[0].phone, s.chamadas[0].templateId], ['5517999990009', TPL.semanal]);
  const tok = t.link.split('/').pop();
  await G.registrarCiencia(Pg, tok, [{ cardId: c1.card_id, acao: 'COBRAR', prazo: '2027-01-19' }], TER);
  const { g1 } = await enviarSegunda();
  const lista = await sql(`SELECT card_id FROM tab_painel_aviso_card WHERE aviso_id = $1`, [g1.id]);
  assert.deepEqual(lista.map(c => c.card_id), [c1.card_id]);
  assert.equal((await G.enviarTeste(Pg, { gestorId: 'g1', telefone: '123', enviar: s.enviar, agora: TER })).ok, false);
});

test('reenviar: pega o WhatsApp atualizado do gestor e manda de novo só o que deu erro', op, async () => {
  await cenario();
  const s = suriFalso(new Set(['5517999990001']));
  await leitura('2027-01-11T09:00:00Z');
  await G.executar({ services: { Pg } }, SEG, { enviar: s.enviar });
  const { g1, g2, g3 } = Object.fromEntries((await avisos()).map(a => [a.gestor_id, a]));
  await sql(`UPDATE tab_painel_gestor SET whatsapp = '5517999990011' WHERE record_id = 'g1'`);
  await sql(`UPDATE tab_painel_gestor SET whatsapp = '5517999990033' WHERE record_id = 'g3'`);
  const ok = suriFalso();
  for (const a of [g1, g2, g3]) await G.reenviar(Pg, { avisoId: a.id, enviar: ok.enviar });
  assert.deepEqual(ok.chamadas.map(c => c.phone).sort(), ['5517999990011', '5517999990033']);   // g2 já tinha ido
  assert.deepEqual((await avisos()).map(a => a.status), ['ENVIADO', 'ENVIADO', 'ENVIADO']);
});
