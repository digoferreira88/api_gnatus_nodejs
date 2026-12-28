// Edição, assinatura, versões e e-mails do TAP (services/tapAcoes.js) num Postgres de verdade.
const { test, before, after, beforeEach, mock } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const T = require('./apoio/chamadoTeste');
const { completo } = require('./apoio/tapCompleto');
const Email = require('../services/chamadoEmail');
const { SENDER } = require('../services/emailService');
const A = require('../services/chamadoAcoes');
const Tap = require('../services/tapAcoes');

const op = { skip: T.pular };
const [ana, bia, rui, lia, max] = [1, 2, 3, 4, 5].map(T.ator);
const st = (status, message) => (message ? { status, message } : { status });
let Pg;
const sql = (q, p) => Pg.pool.query(q, p).then(r => r.rows);
if (T.ligado) {
  before(async () => { Pg = await T.abrir('t_tap_acoes'); mock.method(Email, 'processar', async () => ({})); });
  after(() => Pg.pool.end());
  beforeEach(() => sql('TRUNCATE tab_ti_chamado RESTART IDENTITY CASCADE; UPDATE tab_intranet_usr SET ativo = id <> 6'));
}
const pedido = (extra) => ({ ator: ana, envioId: crypto.randomUUID(), tipo: 'PROJETO', titulo: 'Portal', descricao: 'Planilhas', respostas: { categoria: 'Sistemas' }, arquivos: [], ...extra });
const novo = async (extra) => (await A.abrir(Pg, pedido(extra))).id;
const versoes = (id) => sql('SELECT v.* FROM tab_ti_tap_versao v JOIN tab_ti_tap t ON t.id = v.tap_id WHERE t.chamado_id = $1 ORDER BY v.numero', [id]);
const atual = async (id) => (await versoes(id)).pop();
const emails = async () => (await sql('SELECT para, assunto, texto, html FROM tab_ti_chamado_email ORDER BY id'));
const para = async () => (await emails()).map(e => e.para).sort();
const zerar = () => sql('DELETE FROM tab_ti_chamado_email');
const chamado = async (id) => (await sql('SELECT *, prazo::text prazo, prazo_original::text prazo_original FROM tab_ti_chamado WHERE id = $1', [id]))[0];
const salvar = (ator, chamadoId, secao, valor, revisao = 0) => Tap.salvarSecao(Pg, { ator, chamadoId, secao, valor, revisao });
const porStatus = (id, status, conteudo = completo()) => sql(`UPDATE tab_ti_tap_versao SET status = $2, conteudo = $3
  WHERE id = (SELECT v.id FROM tab_ti_tap_versao v JOIN tab_ti_tap t ON t.id = v.tap_id WHERE t.chamado_id = $1 ORDER BY numero DESC LIMIT 1)`, [id, status, JSON.stringify(conteudo)]);
// Chamado com o TAP pronto e enviado para assinatura: Ana solicita, Bia é gestora, Rui supervisor, Max patrocinador.
async function emAssinatura(conteudo) {
  const id = await novo();
  await porStatus(id, 'EM_ANALISE', conteudo);
  await zerar();
  await Tap.enviarParaAssinatura(Pg, { ator: rui, chamadoId: id, supervisorId: 3 });
  return id;
}
const assinar = async (ator, id, papel, extra = {}) => {
  const v = await atual(id);
  return Tap.assinar(Pg, { ator, chamadoId: id, versaoId: v.id, rodada: v.rodada, papel, decisao: 'APROVADO', ...extra });
};
const todos = async (id) => { await assinar(ana, id, 'SOLICITANTE'); await assinar(bia, id, 'GESTOR'); await assinar(rui, id, 'SUPERVISOR_TI'); await assinar(max, id, 'PATROCINADOR'); };

// ---------- nascimento e edição ----------
test('abrir Projeto cria o TAP 1.0 em elaboração; outro tipo não cria; reenvio não duplica', op, async () => {
  const p = pedido();
  const { id } = await A.abrir(Pg, p); await A.abrir(Pg, p);
  const v = await versoes(id);
  assert.deepEqual(v.map(x => [x.numero, x.status]), [[0, 'EM_ELABORACAO']]);
  assert.deepEqual([v[0].conteudo.identificacao.nome, v[0].conteudo.identificacao.area, v[0].conteudo.identificacao.categoria, v[0].conteudo.contexto.situacao], ['Portal', 'FISCAL', 'Sistemas', 'Planilhas']);
  assert.deepEqual(await versoes(await novo({ tipo: 'SUPORTE', respostas: {} })), []);
});
test('quem edita em cada status', op, async () => {
  const id = await novo();
  const valor = { situacao: 'S', justificativa: 'J' };
  assert.deepEqual(await salvar(ana, id, 'contexto', valor), { revisao: 1 });
  await assert.rejects(salvar(rui, id, 'contexto', valor, 1), st(409));
  await assert.rejects(salvar(bia, id, 'contexto', valor, 1), st(404));
  await porStatus(id, 'EM_ANALISE');
  await assert.rejects(salvar(ana, id, 'contexto', valor, 1), st(409));
  await salvar(rui, id, 'contexto', valor, 1);
  for (const s of ['EM_APROVACAO', 'APROVADO', 'REPROVADO']) {
    await porStatus(id, s);
    for (const a of [ana, rui]) await assert.rejects(salvar(a, id, 'contexto', valor, 2), st(409), s);
  }
});
test('revisão antiga da mesma seção não sobrescreve; seções diferentes não conflitam', op, async () => {
  const id = await novo();
  await salvar(ana, id, 'contexto', { situacao: 'primeira', justificativa: '' });
  await assert.rejects(salvar(ana, id, 'contexto', { situacao: 'segunda', justificativa: '' }), st(409));
  assert.equal((await atual(id)).conteudo.contexto.situacao, 'primeira');
  await Promise.all([salvar(ana, id, 'objetivos', { geral: 'G', especificos: [] }), salvar(ana, id, 'escopo', { dentro: ['D'], fora: [] })]);
  const c = (await atual(id)).conteudo;
  assert.deepEqual([c.objetivos.geral, c.escopo.dentro], ['G', ['D']]);
});
test('alteração guarda antes, depois e autor; salvar igual não grava', op, async () => {
  const id = await novo();
  await salvar(ana, id, 'contexto', { situacao: 'Nova', justificativa: 'J' });
  assert.deepEqual(await salvar(ana, id, 'contexto', { justificativa: 'J', situacao: ' Nova ' }, 1), { revisao: 1 });
  const l = await sql('SELECT secao, autor_id, da_ti, antes, depois FROM tab_ti_tap_alteracao');
  assert.deepEqual(l, [{ secao: 'contexto', autor_id: 1, da_ti: false, antes: { situacao: 'Planilhas', justificativa: '' }, depois: { situacao: 'Nova', justificativa: 'J' } }]);
});
test('gestor e patrocinador têm de ser usuários ativos', op, async () => {
  const id = await novo();
  const ident = (await atual(id)).conteudo.identificacao;
  await assert.rejects(salvar(ana, id, 'identificacao', { ...ident, gestor: 6 }), st(400));
  await assert.rejects(salvar(ana, id, 'identificacao', { ...ident, gestor: 999 }), st(400));
  await salvar(ana, id, 'identificacao', { ...ident, gestor: 2 });
});
test('enviar para análise: o solicitante precisa das seções 1 a 3; a TI pode puxar incompleto', op, async () => {
  const id = await novo(); await zerar();
  await assert.rejects(Tap.enviarParaAnalise(Pg, { ator: ana, chamadoId: id }), (e) => e.status === 400 && /Justificativa/.test(e.message));
  await porStatus(id, 'EM_ELABORACAO');
  await Tap.enviarParaAnalise(Pg, { ator: ana, chamadoId: id });
  assert.equal((await atual(id)).status, 'EM_ANALISE');
  assert.deepEqual(await para(), [SENDER.toLowerCase()]);
  await assert.rejects(Tap.enviarParaAnalise(Pg, { ator: ana, chamadoId: id }), st(409));
  const outro = await novo();
  await Tap.enviarParaAnalise(Pg, { ator: rui, chamadoId: outro });
  assert.equal((await atual(outro)).status, 'EM_ANALISE');
});
test('devolver é só da TI, exige sugestões e avisa o solicitante com o texto', op, async () => {
  const id = await novo(); await porStatus(id, 'EM_ANALISE'); await zerar();
  await assert.rejects(Tap.devolver(Pg, { ator: ana, chamadoId: id, sugestoes: 'x' }), st(403));
  await assert.rejects(Tap.devolver(Pg, { ator: rui, chamadoId: id, sugestoes: ' ' }), st(400));
  await Tap.devolver(Pg, { ator: rui, chamadoId: id, sugestoes: 'Detalhar o <b>escopo</b>' });
  assert.equal((await atual(id)).status, 'EM_ELABORACAO');
  const [m, ...resto] = await emails();
  assert.deepEqual([m.para, resto.length], ['ana@teste.local', 0]);
  assert.ok(m.html.includes('&lt;b&gt;escopo') && m.html.includes(`${Email.BASE}/chamados/${id}/tap"`));
});
test('tipo do chamado: trava com TAP em aprovação ou aprovado; volta a Projeto com o mesmo TAP', op, async () => {
  const id = await novo(); await A.executar(Pg, { ator: rui, id, acao: 'assumir' });
  const mudar = (tipo) => A.executar(Pg, { ator: rui, id, acao: 'atualizar', dados: { tipo } });
  for (const s of ['EM_APROVACAO', 'APROVADO']) { await porStatus(id, s); await assert.rejects(mudar('SUPORTE'), st(409), s); }
  await porStatus(id, 'EM_ANALISE');
  await mudar('SUPORTE'); await mudar('PROJETO');
  assert.equal((await versoes(id)).length, 1);
  const outro = await novo({ tipo: 'SUPORTE', respostas: {} });
  await A.executar(Pg, { ator: rui, id: outro, acao: 'atualizar', dados: { tipo: 'PROJETO' } });
  assert.equal((await versoes(outro)).length, 1);
});
test('chamado cancelado: o TAP só pode ser lido', op, async () => {
  const id = await emAssinatura();
  await A.executar(Pg, { ator: rui, id, acao: 'cancelar', dados: { motivo: 'x' } });
  await assert.rejects(assinar(bia, id, 'GESTOR'), st(409));
  await assert.rejects(Tap.retirar(Pg, { ator: rui, chamadoId: id, motivo: 'x' }), st(409));
  const b = await novo(); await A.executar(Pg, { ator: ana, id: b, acao: 'cancelar' });
  await assert.rejects(salvar(ana, b, 'contexto', { situacao: 'x' }), st(409));
});

// ---------- assinatura ----------
test('enviar para assinatura: só a TI, só depois da análise e só completo', op, async () => {
  const id = await novo();
  const enviar = (ator, supervisorId = 3) => Tap.enviarParaAssinatura(Pg, { ator, chamadoId: id, supervisorId });
  await assert.rejects(enviar(ana), st(403));
  await assert.rejects(enviar(rui), st(409));
  const c = completo(); c.escopo.fora = [];
  await porStatus(id, 'EM_ANALISE', c);
  await assert.rejects(enviar(rui), (e) => e.status === 400 && /Fora do escopo/.test(e.message));
  await porStatus(id, 'EM_ANALISE');
  await assert.rejects(enviar(rui, null), st(400));
  await sql('UPDATE tab_intranet_usr SET ativo = false WHERE id = 5');
  await assert.rejects(enviar(rui), (e) => e.status === 400 && /Max Admin/.test(e.message));
  assert.equal((await atual(id)).status, 'EM_ANALISE');
});
test('pede as 4 assinaturas; quem tem dois papéis recebe um e-mail e assina cada um', op, async () => {
  const c = completo(); c.identificacao.gestor = 5;
  const id = await emAssinatura(c);
  assert.deepEqual(await para(), ['ana@teste.local', 'max@teste.local', 'rui@teste.local']);
  const m = (await emails()).find(e => e.para === 'max@teste.local');
  assert.ok(m.texto.includes('Gestor da área solicitante') && m.texto.includes('Patrocinador') && m.texto.includes(`/chamados/${id}/tap`));
  await assinar(max, id, 'GESTOR');
  await assinar(max, id, 'PATROCINADOR');
  const l = await sql('SELECT papel, decisao, nome FROM tab_ti_tap_assinatura WHERE usuario_id = 5 ORDER BY papel');
  assert.deepEqual(l, [{ papel: 'GESTOR', decisao: 'APROVADO', nome: 'Max Admin' }, { papel: 'PATROCINADOR', decisao: 'APROVADO', nome: 'Max Admin' }]);
});
test('quem não participa: 404; papel de outra pessoa: 403; assinar de novo: 409', op, async () => {
  const c = completo(); c.identificacao.gestor = 5;
  const id = await emAssinatura(c);
  await assert.rejects(assinar(bia, id, 'GESTOR'), st(404));
  await assert.rejects(assinar(ana, id, 'GESTOR'), st(403));
  await assert.rejects(assinar(lia, id, 'GESTOR'), st(403));
  await assinar(ana, id, 'SOLICITANTE');
  await assert.rejects(assinar(ana, id, 'SOLICITANTE'), st(409));
  await assert.rejects(assinar(ana, id, 'NADA'), st(400));
  await assert.rejects(assinar(max, id, 'GESTOR', { decisao: 'TALVEZ' }), st(400));
});
test('a 4ª aprovação aprova, define o prazo e gera só o e-mail de aprovação', op, async () => {
  const id = await emAssinatura();
  await A.executar(Pg, { ator: lia, id, acao: 'assumir' });
  await assinar(ana, id, 'SOLICITANTE'); await assinar(bia, id, 'GESTOR'); await zerar();
  await assinar(rui, id, 'SUPERVISOR_TI');
  assert.deepEqual(await para(), ['ana@teste.local', 'lia@teste.local']);
  assert.equal((await atual(id)).status, 'EM_APROVACAO');
  await zerar();
  await assinar(max, id, 'PATROCINADOR');
  const v = await atual(id);
  assert.equal(v.status, 'APROVADO'); assert.ok(v.aprovada_em);
  assert.deepEqual([(await chamado(id)).prazo, (await chamado(id)).prazo_original], ['2027-06-30', '2027-06-30']);
  const ms = await emails();
  assert.deepEqual(ms.map(e => e.para).sort(), ['ana@teste.local', 'lia@teste.local']);
  assert.ok(ms[0].texto.includes('30/06/2027') && /aprovado/i.test(ms[0].texto));
});
test('as duas últimas assinaturas em paralelo aprovam uma vez só', op, async () => {
  const id = await emAssinatura();
  await assinar(ana, id, 'SOLICITANTE'); await assinar(bia, id, 'GESTOR');
  await Promise.all([assinar(rui, id, 'SUPERVISOR_TI'), assinar(max, id, 'PATROCINADOR')]);
  assert.equal((await atual(id)).status, 'APROVADO');
  const [{ n }] = await sql(`SELECT COUNT(*)::int n FROM tab_ti_chamado_evento WHERE tipo = 'TAP_APROVADO'`);
  assert.equal(n, 1);
});
test('reprovar exige motivo, avisa e bloqueia as demais; retomar abre nova rodada do zero', op, async () => {
  const id = await emAssinatura();
  await assinar(ana, id, 'SOLICITANTE'); await zerar();
  await assert.rejects(assinar(max, id, 'PATROCINADOR', { decisao: 'REPROVADO' }), st(400));
  await assinar(max, id, 'PATROCINADOR', { decisao: 'REPROVADO', motivo: 'Custo alto' });
  assert.equal((await atual(id)).status, 'REPROVADO');
  assert.ok((await emails()).every(e => e.texto.includes('Custo alto')));
  await assert.rejects(assinar(bia, id, 'GESTOR'), st(409));
  await assert.rejects(Tap.retomar(Pg, { ator: ana, chamadoId: id }), st(403));
  await Tap.retomar(Pg, { ator: rui, chamadoId: id });
  await Tap.enviarParaAssinatura(Pg, { ator: rui, chamadoId: id, supervisorId: 4 });
  const l = await sql('SELECT rodada, COUNT(*)::int total, COUNT(decisao)::int feitas FROM tab_ti_tap_assinatura GROUP BY 1 ORDER BY 1');
  assert.deepEqual(l, [{ rodada: 1, total: 4, feitas: 2 }, { rodada: 2, total: 4, feitas: 0 }]);
});
test('retirar avisa só quem não assinou, e a tela antiga não assina a rodada nova', op, async () => {
  const id = await emAssinatura();
  const velha = await atual(id);
  await assinar(ana, id, 'SOLICITANTE'); await zerar();
  await assert.rejects(Tap.retirar(Pg, { ator: rui, chamadoId: id, motivo: '' }), st(400));
  await Tap.retirar(Pg, { ator: rui, chamadoId: id, motivo: 'Gestora de férias' });
  assert.deepEqual(await para(), ['bia@teste.local', 'max@teste.local', 'rui@teste.local']);
  await assert.rejects(assinar(bia, id, 'GESTOR'), st(409));
  await Tap.enviarParaAssinatura(Pg, { ator: rui, chamadoId: id, supervisorId: 3 });
  await assert.rejects(assinar(bia, id, 'GESTOR', { rodada: velha.rodada }), st(409));
  const [{ n }] = await sql(`SELECT COUNT(*)::int n FROM tab_ti_tap_assinatura WHERE papel = 'GESTOR' AND decisao IS NOT NULL`);
  assert.equal(n, 0);
});
test('nova versão copia o conteúdo e a 1.0 segue aprovada; mudar a conclusão muda o prazo', op, async () => {
  const id = await emAssinatura(); 
  await assert.rejects(Tap.novaVersao(Pg, { ator: rui, chamadoId: id, motivo: 'x' }), st(409));
  await todos(id); await zerar();
  await assert.rejects(Tap.novaVersao(Pg, { ator: ana, chamadoId: id, motivo: 'x' }), st(403));
  await assert.rejects(Tap.novaVersao(Pg, { ator: rui, chamadoId: id, motivo: '' }), st(400));
  await Tap.novaVersao(Pg, { ator: rui, chamadoId: id, motivo: 'Novo módulo' });
  assert.deepEqual((await versoes(id)).map(v => [v.numero, v.status]), [[0, 'APROVADO'], [1, 'EM_ANALISE']]);
  assert.deepEqual(await para(), ['ana@teste.local']);
  const ident = (await atual(id)).conteudo.identificacao;
  assert.deepEqual(ident, completo().identificacao);
  await assert.rejects(Tap.novaVersao(Pg, { ator: rui, chamadoId: id, motivo: 'x' }), st(409));
  await salvar(rui, id, 'identificacao', { ...ident, conclusao: '2027-09-30' });
  await Tap.enviarParaAssinatura(Pg, { ator: rui, chamadoId: id, supervisorId: 3 });
  await todos(id);
  assert.deepEqual((await versoes(id)).map(v => v.status), ['APROVADO', 'APROVADO']);
  assert.deepEqual([(await chamado(id)).prazo, (await chamado(id)).prazo_original], ['2027-09-30', '2027-06-30']);
});
test('o pedido de assinatura não leva conversa nem sugestões, e o assunto traz o código', op, async () => {
  const id = await novo({ titulo: 'Portal <b>novo</b>' }); await porStatus(id, 'EM_ANALISE');
  await Tap.devolver(Pg, { ator: rui, chamadoId: id, sugestoes: 'SEGREDO' });
  await porStatus(id, 'EM_ANALISE'); await zerar();
  await Tap.enviarParaAssinatura(Pg, { ator: rui, chamadoId: id, supervisorId: 3 });
  for (const m of await emails()) {
    assert.ok(!m.texto.includes('SEGREDO') && !m.html.includes('<b>novo'));
    assert.equal(m.assunto, '[TAP-TI-001] Portal <b>novo</b>');
  }
});

// ---------- revisão final ----------
test('solicitante que saiu da empresa: a TI troca e o termo segue para assinatura', op, async () => {
  const id = await novo();
  await porStatus(id, 'EM_ANALISE');
  const trocar = (solicitanteId, ator = rui) => A.executar(Pg, { ator, id, acao: 'atualizar', dados: { solicitanteId } });
  await assert.rejects(trocar(2), st(409, 'O solicitante só é trocado quando perde o acesso à intranet.'));
  await sql('UPDATE tab_intranet_usr SET ativo = FALSE WHERE id = 1');
  await assert.rejects(Tap.enviarParaAssinatura(Pg, { ator: rui, chamadoId: id, supervisorId: 3 }), st(400, 'Solicitante: Ana Souza não tem mais acesso à intranet. Troque o solicitante no chamado.'));
  for (const errado of [6, 99, null, 'x', 1]) await assert.rejects(trocar(errado), st(400), String(errado));
  await zerar();
  await trocar(2);
  assert.equal((await chamado(id)).solicitante_id, 2);
  const [ev] = await sql(`SELECT dados FROM tab_ti_chamado_evento WHERE tipo = 'ATUALIZADO'`);
  assert.deepEqual(ev.dados.mudancas, { solicitante: { de: 'Ana Souza', para: 'Bia Lima' } });
  const [m] = await emails();
  assert.equal(m.para, 'bia@teste.local');
  assert.match(m.texto, /Solicitante: Ana Souza -> Bia Lima/);
  await Tap.enviarParaAssinatura(Pg, { ator: rui, chamadoId: id, supervisorId: 3 });
  const a = await sql(`SELECT usuario_id FROM tab_ti_tap_assinatura WHERE papel = 'SOLICITANTE'`);
  assert.deepEqual(a, [{ usuario_id: 2 }]);
});
test('com o termo em assinatura, o solicitante só é trocado depois de retirar', op, async () => {
  const id = await emAssinatura();
  await sql('UPDATE tab_intranet_usr SET ativo = FALSE WHERE id = 1');
  const trocar = () => A.executar(Pg, { ator: rui, id, acao: 'atualizar', dados: { solicitanteId: 2 } });
  await assert.rejects(trocar(), st(409, 'O termo está em assinatura. Retire-o antes de trocar o solicitante.'));
  await Tap.retirar(Pg, { ator: rui, chamadoId: id, motivo: 'Saiu' });
  await trocar();
});
test('os dois últimos ao mesmo tempo geram um só e-mail de aprovação ao solicitante', op, async () => {
  const id = await emAssinatura();
  await assinar(ana, id, 'SOLICITANTE'); await assinar(bia, id, 'GESTOR');
  await zerar();
  await Promise.all([assinar(rui, id, 'SUPERVISOR_TI'), assinar(max, id, 'PATROCINADOR')]);
  assert.equal((await emails()).filter(e => e.para === 'ana@teste.local' && e.texto.includes('Todos assinaram')).length, 1);
});
