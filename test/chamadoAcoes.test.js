// Ações dos chamados de TI (services/chamadoAcoes.js) num Postgres de verdade.
const { test, before, after, beforeEach, mock } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const T = require('./apoio/chamadoTeste');
const Email = require('../services/chamadoEmail');
const A = require('../services/chamadoAcoes');

const op = { skip: T.pular };
const [ana, bia, rui, lia] = [1, 2, 3, 4].map(T.ator);
let Pg;
const sql = (q, p) => Pg.pool.query(q, p).then(r => r.rows);
if (T.ligado) {
  before(async () => { Pg = await T.abrir('t_chamado_acoes'); mock.method(Email, 'processar', async () => ({ enviados: 0, falhas: 0 })); });
  after(async () => { await Pg.pool.end(); });
  beforeEach(() => sql('TRUNCATE tab_ti_chamado RESTART IDENTITY CASCADE'));
}
const pedido = (extra = {}) => ({ ator: ana, envioId: crypto.randomUUID(), tipo: 'SUPORTE', titulo: 'PC lento', descricao: 'Demora', bloqueia: false, respostas: {}, arquivos: [], ...extra });
const novo = async (extra) => (await A.abrir(Pg, pedido(extra))).id;
const ler = async (id) => (await sql('SELECT *, prazo::text prazo, prazo_original::text prazo_original FROM tab_ti_chamado WHERE id = $1', [id]))[0];
const agir = (ator, id, acao, dados = {}) => A.executar(Pg, { ator, id, acao, dados });
const emails = async () => (await sql('SELECT para FROM tab_ti_chamado_email ORDER BY id')).map(e => e.para);
const zerar = () => sql('DELETE FROM tab_ti_chamado_email');
const st = (status) => ({ status });

test('mesmo envioId em paralelo cria um chamado e um conjunto de e-mails', op, async () => {
  const p = pedido();
  const r = await Promise.all([A.abrir(Pg, p), A.abrir(Pg, p), A.abrir(Pg, p)]);
  assert.equal(new Set(r.map(x => x.id)).size, 1);
  assert.equal(r.filter(x => !x.repetido).length, 1);
  assert.equal((await emails()).length, 2);
});
test('abrir grava setor, prazos e prioridade, e Alta quando bloqueia', op, async () => {
  const c = await ler(await novo({ bloqueia: true }));
  assert.equal(c.setor, 'FISCAL');
  assert.equal(c.prioridade, 'ALTA');
  assert.equal(c.status, 'NOVO');
  assert.ok(c.prazo && c.prazo === c.prazo_original);
  assert.equal((await ler(await novo())).prioridade, 'MEDIA');
});
test('setor por usuário; sem isso, pela matrícula sem zeros; ambíguo devolve null', op, async () => {
  assert.equal(await A.setorDoUsuario(Pg, 1), 'FISCAL');
  assert.equal(await A.setorDoUsuario(Pg, 2), 'RH');
  assert.equal(await A.setorDoUsuario(Pg, 3), null);
  await sql(`INSERT INTO tab_uni_colaborador (chave, matricula, nome, depto_desc) VALUES ('dup', '0102', 'Outro', 'VENDAS')`);
  assert.equal(await A.setorDoUsuario(Pg, 2), null);
  await sql(`DELETE FROM tab_uni_colaborador WHERE chave = 'dup'`);
  assert.deepEqual(await A.listarSetores(Pg), ['FISCAL', 'RH']);
});
test('sem setor no cadastro precisa escolher um da lista', op, async () => {
  await assert.rejects(novo({ ator: rui }), st(400));
  await assert.rejects(novo({ ator: rui, setor: 'INVENTADO' }), st(400));
  assert.equal((await ler(await novo({ ator: rui, setor: 'RH' }))).setor, 'RH');
});
test('TI abre em nome do colega; usuário comum não pode', op, async () => {
  const c = await ler(await novo({ ator: rui, solicitanteId: 1 }));
  assert.deepEqual([c.solicitante_id, c.aberto_por, c.setor], [1, 3, 'FISCAL']);
  await assert.rejects(novo({ solicitanteId: 2 }), st(403));
  await assert.rejects(novo({ ator: rui, solicitanteId: 6, setor: 'RH' }), st(400));   // inativo
});
test('desligado para todos, só a TI abre', op, async () => {
  await sql(`UPDATE tab_ti_chamado_config SET valor = 'false'`);
  try {
    await assert.rejects(novo(), st(403));
    assert.ok(await novo({ ator: rui, setor: 'RH' }));
  } finally { await sql(`UPDATE tab_ti_chamado_config SET valor = 'true'`); }
});
test('abertura inválida: título vazio ou longo, descrição vazia, tipo inativo', op, async () => {
  await assert.rejects(novo({ titulo: ' ' }), st(400));
  await assert.rejects(novo({ titulo: 'x'.repeat(151) }), st(400));
  await assert.rejects(novo({ descricao: '' }), st(400));
  await assert.rejects(novo({ envioId: 'abc' }), st(400));
  await sql(`UPDATE tab_ti_chamado_tipo SET ativo = false WHERE codigo = 'EMAIL'`);
  await assert.rejects(novo({ tipo: 'EMAIL' }), st(400));
});
test('dois assumem juntos: um consegue, o outro recebe 409 com o nome', op, async () => {
  const id = await novo();
  const r = await Promise.allSettled([agir(rui, id, 'assumir'), agir(lia, id, 'assumir')]);
  assert.equal(r.filter(x => x.status === 'fulfilled').length, 1);
  const e = r.find(x => x.status === 'rejected').reason;
  assert.equal(e.status, 409);
  assert.match(e.message, /Rui TI|Lia TI/);
  assert.equal((await ler(id)).status, 'EM_ATENDIMENTO');
});
test('quem não é dono nem TI recebe 404 em tudo; dono recebe 403 em ação da TI', op, async () => {
  const id = await novo();
  for (const acao of ['assumir', 'atualizar', 'resolver', 'confirmar', 'encerrar', 'reabrir', 'cancelar']) await assert.rejects(agir(bia, id, acao), st(404), acao);
  await assert.rejects(A.responder(Pg, { ator: bia, id, texto: 'oi', arquivos: [] }), st(404));
  await assert.rejects(agir(rui, 9999, 'assumir'), st(404));
  for (const acao of ['assumir', 'atualizar', 'resolver', 'encerrar']) await assert.rejects(agir(ana, id, acao), st(403), acao);
  await assert.rejects(agir(rui, id, 'toString'), st(400));
});
test('mudar status de Novo sem responsável: quem mudou vira responsável', op, async () => {
  const id = await novo();
  await agir(rui, id, 'atualizar', { status: 'ORCAMENTO' });
  const c = await ler(id);
  assert.deepEqual([c.status, c.responsavel_id, !!c.assumido_em], ['ORCAMENTO', 3, true]);
});
test('indicar responsável em Novo passa para Em atendimento; sem permissão de atender, 400', op, async () => {
  const id = await novo();
  for (const responsavelId of [2, 6, null]) await assert.rejects(agir(rui, id, 'atualizar', { responsavelId }), st(400));
  await zerar();
  await agir(rui, id, 'atualizar', { responsavelId: 4 });
  assert.deepEqual([(await ler(id)).status, (await ler(id)).responsavel_id], ['EM_ATENDIMENTO', 4]);
  assert.deepEqual((await emails()).sort(), ['ana@teste.local', 'lia@teste.local']);
});
test('mudar status, prazo e prioridade juntos gera um e-mail só', op, async () => {
  const id = await novo(); await agir(rui, id, 'assumir'); await zerar();
  await agir(rui, id, 'atualizar', { status: 'COMPRAS', prazo: '2027-03-01', motivo: 'Fornecedor', prioridade: 'BAIXA' });
  assert.deepEqual(await emails(), ['ana@teste.local']);
  const [ev] = await sql(`SELECT dados FROM tab_ti_chamado_evento WHERE tipo = 'ATUALIZADO'`);
  assert.deepEqual(Object.keys(ev.dados.mudancas).sort(), ['prazo', 'prioridade', 'status']);
});
test('mudar prazo exige motivo e não altera o original; o primeiro prazo do projeto vira o original', op, async () => {
  const id = await novo(); const antes = await ler(id);
  await assert.rejects(agir(rui, id, 'atualizar', { prazo: '2027-03-01' }), st(400));
  await assert.rejects(agir(rui, id, 'atualizar', { prazo: '2027-02-31', motivo: 'x' }), st(400));
  await agir(rui, id, 'atualizar', { prazo: '2027-03-01', motivo: 'Peça' });
  assert.deepEqual([(await ler(id)).prazo, (await ler(id)).prazo_original], ['2027-03-01', antes.prazo_original]);
  const pj = await novo({ tipo: 'PROJETO', respostas: { projeto_nome: 'P', categoria: 'BI', justificativa: 'j', objetivo: 'o', usuarios_chave: 'u' } });
  assert.equal((await ler(pj)).prazo, null);
  await agir(rui, pj, 'atualizar', { prazo: '2027-06-01' });
  assert.equal((await ler(pj)).prazo_original, '2027-06-01');
});
test('só o número da SC não gera e-mail; nada mudou dá 400', op, async () => {
  const id = await novo(); await agir(rui, id, 'assumir'); await zerar();
  await agir(rui, id, 'atualizar', { scNumero: '012345' });
  assert.equal((await ler(id)).sc_numero, '012345');
  assert.deepEqual(await emails(), []);
  await assert.rejects(agir(rui, id, 'atualizar', { scNumero: '012345', prioridade: 'MEDIA' }), st(400));
  await assert.rejects(agir(rui, id, 'atualizar', { status: 'RESOLVIDO' }), st(400));
});
test('mudar o tipo preserva as respostas e cria o checklist do novo tipo', op, async () => {
  const id = await novo({ tipo: 'INTERNET', respostas: { problema: 'Internet lenta' } });
  await agir(rui, id, 'atualizar', { tipo: 'ACESSO' });
  assert.deepEqual((await ler(id)).respostas, { problema: 'Internet lenta' });
  assert.equal((await sql('SELECT 1 FROM tab_ti_chamado_check')).length, 7);
});
test('checklist: só a TI marca, e só item que existe', op, async () => {
  const id = await novo({ tipo: 'ACESSO', respostas: { sistemas: ['VPN'] } });
  await A.marcarCheck(Pg, { ator: rui, id, item: 'VPN', feito: true });
  assert.deepEqual(await sql('SELECT item, feito_por FROM tab_ti_chamado_check WHERE feito'), [{ item: 'VPN', feito_por: 3 }]);
  await assert.rejects(A.marcarCheck(Pg, { ator: rui, id, item: 'Nada', feito: true }), st(404));
  await assert.rejects(A.marcarCheck(Pg, { ator: ana, id, item: 'VPN', feito: true }), st(403));
});
test('TI pede informação numa ação só; resposta do dono devolve para Em atendimento', op, async () => {
  const id = await novo(); await zerar();
  await A.responder(Pg, { ator: rui, id, texto: 'Qual sala?', aguardar: true, arquivos: [] });
  assert.deepEqual([(await ler(id)).status, (await ler(id)).responsavel_id], ['AGUARDANDO_USUARIO', 3]);
  assert.deepEqual(await emails(), ['ana@teste.local']);
  await zerar();
  await A.responder(Pg, { ator: ana, id, texto: 'Sala 2', arquivos: [] });
  assert.equal((await ler(id)).status, 'EM_ATENDIMENTO');
  assert.deepEqual(await emails(), ['rui@teste.local']);
});
test('nota interna: recusada ao dono, sem e-mail quando é da TI, e anexo também interno', op, async () => {
  const id = await novo(); await zerar();
  await assert.rejects(A.responder(Pg, { ator: ana, id, texto: 'x', interno: true, arquivos: [] }), st(403));
  await A.responder(Pg, { ator: rui, id, texto: 'suspeito', interno: true, arquivos: [{ nome: 'a.pdf', caminho: 'c', mime: 'application/pdf', tamanho: 1 }] });
  assert.deepEqual(await emails(), []);
  assert.deepEqual(await sql('SELECT interno FROM tab_ti_chamado_anexo'), [{ interno: true }]);
});
test('mensagem vazia dá 400; só anexo é aceito', op, async () => {
  const id = await novo();
  await assert.rejects(A.responder(Pg, { ator: ana, id, texto: ' ', arquivos: [] }), st(400));
  await A.responder(Pg, { ator: ana, id, texto: '', arquivos: [{ nome: 'a.pdf', caminho: 'c', mime: 'application/pdf', tamanho: 1 }] });
});
test('ciclo: resolver, reabrir limpa, resolver, confirmar com nota; final não aceita mensagem', op, async () => {
  const id = await novo();
  await assert.rejects(agir(rui, id, 'resolver', { solucao: ' ' }), st(400));
  await agir(rui, id, 'resolver', { solucao: 'Troquei o cabo' });
  await assert.rejects(agir(ana, id, 'reabrir', {}), st(400));
  await agir(ana, id, 'reabrir', { motivo: 'Voltou' });
  let c = await ler(id);
  assert.deepEqual([c.status, c.responsavel_id, c.solucao, c.resolvido_em, c.nota], ['EM_ATENDIMENTO', 3, null, null, null]);
  await agir(rui, id, 'resolver', { solucao: 'Troquei a placa' });
  for (const nota of [0, 6, 4.5, undefined, '5x']) await assert.rejects(agir(ana, id, 'confirmar', { nota }), st(400));
  await assert.rejects(agir(rui, id, 'confirmar', { nota: 5 }), st(403));
  await agir(ana, id, 'confirmar', { nota: 5, notaObs: 'Rápido' });
  c = await ler(id);
  assert.deepEqual([c.status, c.nota, c.nota_obs, !!c.encerrado_em], ['ENCERRADO', 5, 'Rápido', true]);
  await assert.rejects(A.responder(Pg, { ator: ana, id, texto: 'oi', arquivos: [] }), st(409));
  await assert.rejects(agir(ana, id, 'reabrir', { motivo: 'x' }), st(409));
  await agir(rui, id, 'reabrir', { motivo: 'Engano' });
  assert.equal((await ler(id)).nota, null);
});
test('TI encerra Resolvido sem nota', op, async () => {
  const id = await novo();
  await assert.rejects(agir(rui, id, 'encerrar'), st(409));
  await agir(rui, id, 'resolver', { solucao: 'ok' });
  await agir(rui, id, 'encerrar');
  assert.deepEqual([(await ler(id)).status, (await ler(id)).nota], ['ENCERRADO', null]);
});
test('cancelar: dono só em Novo; TI sempre com motivo', op, async () => {
  const a = await novo(); await agir(ana, a, 'cancelar');
  assert.equal((await ler(a)).status, 'CANCELADO');
  const b = await novo(); await agir(rui, b, 'assumir');
  await assert.rejects(agir(ana, b, 'cancelar'), st(409));
  await assert.rejects(agir(rui, b, 'cancelar'), st(400));
  await agir(rui, b, 'cancelar', { motivo: 'Duplicado' });
  await assert.rejects(agir(rui, b, 'reabrir', { motivo: 'x' }), st(409));
});
test('falha ao enfileirar desfaz tudo; falha ao enviar não desfaz nada', op, async (t) => {
  const id = await novo();
  const m = t.mock.method(Email, 'enfileirar', async () => { throw new Error('fila'); });
  await assert.rejects(agir(rui, id, 'assumir'), /fila/);
  m.mock.restore();
  assert.equal((await ler(id)).status, 'NOVO');
  t.mock.method(Email, 'processar', async () => { throw new Error('Graph'); });
  t.mock.method(console, 'error', () => {});
  await agir(rui, id, 'assumir');
  assert.equal((await ler(id)).status, 'EM_ATENDIMENTO');
});
