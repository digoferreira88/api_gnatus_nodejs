// E-mails dos chamados de TI (services/chamadoEmail.js): quem recebe, texto e fila.
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const T = require('./apoio/chamadoTeste');
const Email = require('../services/chamadoEmail');
const { SENDER } = require('../services/emailService');

const ana = { id: 1, nome: 'Ana Souza', email: 'ana@x', ativo: true };
const rui = { id: 3, nome: 'Rui TI', email: 'rui@x', ativo: true };
const lia = { id: 4, nome: 'Lia TI', email: 'lia@x', ativo: true };
const base = { id: 132, titulo: 'Impressora não imprime', tipoNome: 'Suporte impressora', status: 'EM_ATENDIMENTO',
  prioridade: 'ALTA', prazo: '2027-01-12', solicitante: ana, responsavel: rui };
const montar = (acontecimento, { chamado = {}, autor = rui, dados = {} } = {}) =>
  Email.montar({ acontecimento, chamado: { ...base, ...chamado }, autor, dados });
const para = (...a) => montar(...a).map(m => m.para).sort();

test('quem recebe em cada acontecimento', () => {
  assert.deepEqual(para('ABERTO', { chamado: { responsavel: null }, autor: ana }), ['ana@x', SENDER].sort());
  assert.deepEqual(para('ASSUMIDO'), ['ana@x']);
  assert.deepEqual(para('ATUALIZADO', { autor: lia, dados: { mudancas: { responsavel: { de: 'Lia TI', para: 'Rui TI' } } } }), ['ana@x', 'rui@x']);
  assert.deepEqual(para('ATUALIZADO', { autor: lia, dados: { mudancas: { prioridade: { de: 'MEDIA', para: 'ALTA' } } } }), ['ana@x']);
  assert.deepEqual(para('RESPOSTA_TI'), ['ana@x']);
  assert.deepEqual(para('RESPOSTA_USUARIO', { autor: ana }), ['rui@x']);
  assert.deepEqual(para('RESPOSTA_USUARIO', { autor: ana, chamado: { responsavel: null } }), [SENDER]);
  assert.deepEqual(para('RESOLVIDO'), ['ana@x']);
  assert.deepEqual(para('REABERTO', { autor: ana }), ['ana@x', 'rui@x']);
  assert.deepEqual(para('ENCERRADO', { autor: ana }), ['ana@x', 'rui@x']);
  assert.deepEqual(para('ENCERRADO', { autor: rui }), ['ana@x']);
  assert.deepEqual(para('CANCELADO', { autor: ana, chamado: { responsavel: null } }), ['ana@x', SENDER].sort());
  assert.deepEqual(para('CANCELADO', { autor: rui }), ['ana@x']);
});
test('HTML digitado vira texto, no título, na mensagem e no nome', () => {
  const [m] = montar('RESPOSTA_TI', { chamado: { titulo: '<img src=x onerror=1>' }, autor: { ...rui, nome: '<b>Rui</b>' }, dados: { texto: '<script>1</script>\nlinha 2' } });
  assert.ok(m.html.includes('&lt;img src=x') && m.html.includes('&lt;script&gt;') && m.html.includes('&lt;b&gt;Rui'));
  assert.ok(!/<img|<script|<b>Rui/.test(m.html));
  assert.ok(m.html.includes('<br>linha 2'));
});
test('responsável inativo: o aviso vai para a caixa da TI', () =>
  assert.deepEqual(para('RESPOSTA_USUARIO', { autor: ana, chamado: { responsavel: { ...rui, ativo: false } } }), [SENDER]));
test('solicitante inativo não recebe', () => assert.deepEqual(para('RESOLVIDO', { chamado: { solicitante: { ...ana, ativo: false } } }), []));
test('mesma pessoa em dois papéis recebe um e-mail só', () =>
  assert.deepEqual(para('REABERTO', { chamado: { solicitante: rui } }), ['rui@x']));
test('assunto em uma linha, link e aviso de responder pela intranet', () => {
  const [m] = montar('ASSUMIDO');
  assert.equal(m.assunto, '[Chamado #132] Impressora não imprime');
  assert.ok(m.html.includes(`${Email.BASE}/chamados/132"`) && m.texto.includes(`${Email.BASE}/chamados/132`));
  assert.ok(m.html.includes('Responda pela intranet') && m.texto.includes('Responda pela intranet'));
  assert.equal(montar('ASSUMIDO', { chamado: { titulo: 'a\r\nBcc: b' } })[0].assunto, '[Chamado #132] a Bcc: b');
});
test('atualização lista o que mudou, em português, com o motivo', () => {
  const [m] = montar('ATUALIZADO', { dados: { motivo: 'Peça atrasou', mudancas: {
    status: { de: 'ORCAMENTO', para: 'COMPRAS' }, prazo: { de: null, para: '2027-01-20' } } } });
  for (const t of ['Orçamento', 'Compras', 'sem prazo', '20/01/2027', 'Peça atrasou']) assert.ok(m.texto.includes(t), t);
});
test('Resolvido traz a solução e os botões que só abrem a tela', () => {
  const [m] = montar('RESOLVIDO', { dados: { texto: 'Troquei o cabo' } });
  assert.ok(m.html.includes('Troquei o cabo') && m.html.includes('Confirmar solução') && m.html.includes('Reabrir'));
  for (const [, href] of m.html.matchAll(/href="([^"]+)"/g)) assert.equal(href, `${Email.BASE}/chamados/132`);
});

// ---------- fila, no banco ----------
const op = { skip: T.pular };
let Pg, ev;
const sql = (q, p) => Pg.pool.query(q, p).then(r => r.rows);
if (T.ligado) {
  before(async () => {
    Pg = await T.abrir('t_chamado_email');
    await sql(`INSERT INTO tab_ti_chamado (envio_id, tipo, titulo, descricao, solicitante_id, aberto_por, setor)
               VALUES (gen_random_uuid(), 'SUPORTE', 't', 'd', 1, 1, 'FISCAL')`);
    [ev] = await sql(`INSERT INTO tab_ti_chamado_evento (chamado_id, tipo, autor_id) VALUES (1, 'ABERTO', 1) RETURNING id`);
  });
  after(async () => { await Pg.pool.end(); });
  beforeEach(() => sql('DELETE FROM tab_ti_chamado_email'));
}
const por = (n = 1) => Pg.withTransaction(c => Email.enfileirar(c, { chamadoId: 1, eventoId: ev.id,
  mensagens: Array.from({ length: n }, (_, i) => ({ para: `p${i}@x`, assunto: 'a', html: 'h', texto: 't' })) }));
const daqui = (min) => new Date(Date.now() + min * 60000);

test('envia e marca como enviado', op, async () => {
  await por(2);
  const idos = [];
  assert.deepEqual(await Email.processar(Pg, async (m) => { idos.push(m); }, daqui(1)), { enviados: 2, falhas: 0 });
  assert.deepEqual(idos[0], { to: 'p0@x', subject: 'a', html: 'h', text: 't' });
  assert.deepEqual((await sql('SELECT status FROM tab_ti_chamado_email')).map(r => r.status), ['ENVIADO', 'ENVIADO']);
});
test('falha reagenda e na 5ª vez vira FALHA', op, async () => {
  await por();
  const quebra = async () => { throw new Error('Graph fora'); };
  let agora = daqui(1);
  await Email.processar(Pg, quebra, agora);
  assert.deepEqual(await Email.processar(Pg, quebra, agora), { enviados: 0, falhas: 0 });   // ainda não é hora
  for (let i = 0; i < 4; i++) { agora = new Date(agora.getTime() + 61 * 60000); await Email.processar(Pg, quebra, agora); }
  const [r] = await sql('SELECT status, tentativas, erro FROM tab_ti_chamado_email');
  assert.deepEqual(r, { status: 'FALHA', tentativas: 5, erro: 'Graph fora' });
});
test('dois processar() ao mesmo tempo não enviam em dobro', op, async () => {
  await por(10);
  const idos = [];
  const enviar = async (m) => { await new Promise(r => setTimeout(r, 5)); idos.push(m.to); };
  await Promise.all([1, 2, 3].map(() => Email.processar(Pg, enviar, daqui(1))));
  assert.equal(idos.length, 10);
  assert.equal(new Set(idos).size, 10);
});
test('ENVIANDO parado há mais de 10 min volta para a fila', op, async () => {
  await por();
  await sql(`UPDATE tab_ti_chamado_email SET status = 'ENVIANDO', proxima_em = NOW() + INTERVAL '10 min'`);
  assert.equal((await Email.processar(Pg, async () => {}, daqui(5))).enviados, 0);
  assert.equal((await Email.processar(Pg, async () => {}, daqui(11))).enviados, 1);
});
