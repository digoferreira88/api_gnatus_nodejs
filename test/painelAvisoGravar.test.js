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
