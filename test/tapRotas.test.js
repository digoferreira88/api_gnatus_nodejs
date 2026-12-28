// Leitura, rotas e PDF do TAP de ponta a ponta: quem vê o quê.
const { test, before, after, beforeEach, mock } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const T = require('./apoio/chamadoTeste');
const { completo } = require('./apoio/tapCompleto');

const op = { skip: T.pular };
let Pg, srv, base;
const token = (id, type = 'usuario') => ({ Authorization: `Bearer ${Buffer.from(JSON.stringify({ id, type })).toString('base64')}` });
if (T.ligado) {
  before(async () => {
    Pg = await T.abrir('t_tap_rotas');
    mock.method(require('../services/chamadoEmail'), 'processar', async () => ({}));
    mock.method(require('../services/auditoria'), 'registrar', async () => {});
    await Pg.pool.query(`INSERT INTO tab_intranet_usr_franqueado (id, nome, email, senha, ativo) VALUES (3, 'Franq', 'f@x', 'x', true)`);
    const express = require('express');
    const app = express();
    app.services = { Pg, Mysql: {}, Jwt: { verify: (t) => JSON.parse(Buffer.from(t, 'base64')) } };
    app.use(express.json());
    const auth = require('../middlewares/authentication')(app);
    const pasta = path.join(__dirname, '../resources/chamados');
    for (const f of fs.readdirSync(pasta).filter(x => !x.startsWith('_'))) {
      const r = require(path.join(pasta, f))(app);
      app[r.verb](`/chamados${r.route}`, auth, ...(r.middlewares || []), r.handler);
    }
    srv = app.listen(0); await new Promise(ok => srv.once('listening', ok));
    base = `http://127.0.0.1:${srv.address().port}/chamados`;
  });
  after(async () => { srv.close(); await Pg.pool.end(); });
  beforeEach(() => Pg.pool.query('TRUNCATE tab_ti_chamado RESTART IDENTITY CASCADE'));
}
const get = (rota, quem) => fetch(base + rota, { headers: token(...[].concat(quem)) });
const ler = async (rota, quem) => { const r = await get(rota, quem); assert.equal(r.status, 200, rota); return r.json(); };
const envia = (verb, rota, quem, body) => fetch(base + rota, { method: verb, headers: { ...token(quem), 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const acao = (id, quem, nome, dados = {}) => envia('POST', `/detalhe/${id}/tap/acao`, quem, { acao: nome, dados });
async function novo() {
  const fd = new FormData();
  fd.append('dados', JSON.stringify({ envioId: crypto.randomUUID(), tipo: 'PROJETO', titulo: 'Portal', descricao: 'D', respostas: { categoria: 'BI' } }));
  return (await (await fetch(`${base}/abrir`, { method: 'POST', headers: token(1), body: fd })).json()).id;
}
async function preencher(id, quem) {
  const c = completo();
  for (const secao of Object.keys(c)) {
    const { revisoes } = await ler(`/detalhe/${id}/tap`, quem);
    const r = await envia('PUT', `/detalhe/${id}/tap/secao`, quem, { secao, valor: c[secao], revisao: revisoes[secao] || 0 });
    assert.equal(r.status, 200, secao);
  }
}
async function emAssinatura() {
  const id = await novo();
  await preencher(id, 1);
  assert.equal((await acao(id, 1, 'enviar')).status, 200);
  assert.equal((await acao(id, 3, 'assinatura', { supervisorId: 3 })).status, 200);
  return id;
}

test('o que cada um pode em cada etapa', op, async () => {
  const id = await novo();
  const pode = async (q) => (await ler(`/detalhe/${id}/tap`, q)).pode.sort();
  assert.deepEqual([await pode(1), await pode(3)], [['editar', 'enviar'], ['enviar']]);
  await preencher(id, 1); await acao(id, 1, 'enviar');
  assert.deepEqual([await pode(1), await pode(3)], [[], ['assinatura', 'devolver', 'editar']]);
  await acao(id, 3, 'assinatura', { supervisorId: 3 });
  assert.deepEqual([await pode(1), await pode(2), await pode(3), await pode(4)], [['assinar'], ['assinar'], ['assinar', 'retirar'], ['retirar']]);
});
test('assinante lê o termo e o PDF, e mais nada do chamado', op, async () => {
  const id = await emAssinatura();
  const t = await ler(`/detalhe/${id}/tap`, 2);
  assert.equal(t.codigo, 'TAP-TI-001');
  assert.equal(t.conteudo.objetivos.geral, 'Pedidos em um só lugar');
  assert.deepEqual([t.pessoas[2], t.pessoas[5]], ['Bia Lima', 'Max Admin']);
  assert.equal(t.alteracoes, undefined);
  assert.equal((await get(`/detalhe/${id}`, 2)).status, 404);
  const pdf = await get(`/detalhe/${id}/tap/pdf`, 2);
  assert.equal(pdf.headers.get('content-type'), 'application/pdf');
  assert.equal(Buffer.from(await pdf.arrayBuffer()).subarray(0, 4).toString(), '%PDF');
  for (const q of [1, 3]) assert.ok((await ler(`/detalhe/${id}/tap`, q)).alteracoes.length > 0);
});
test('quem não participa recebe 404 nas 4 rotas; franqueado, 403', op, async () => {
  const id = await novo();
  assert.equal((await get(`/detalhe/${id}/tap`, 2)).status, 404);
  assert.equal((await get(`/detalhe/${id}/tap/pdf`, 2)).status, 404);
  assert.equal((await envia('PUT', `/detalhe/${id}/tap/secao`, 2, { secao: 'contexto', valor: {}, revisao: 0 })).status, 404);
  assert.equal((await acao(id, 2, 'enviar')).status, 404);
  assert.equal((await get('/detalhe/999/tap', 3)).status, 404);
  assert.equal((await get(`/detalhe/${id}/tap`, [3, 'franqueado'])).status, 403);
  assert.equal((await get('/tap-pessoas', [3, 'franqueado'])).status, 403);
  assert.equal((await acao(id, 1, 'constructor')).status, 400);
});
test('assinaturas pendentes: contador, lista e fim depois de assinar', op, async () => {
  const id = await emAssinatura();
  assert.equal((await ler('/contexto', 2)).contadores.assinaturas, 1);
  const [p, ...resto] = await ler('/tap-pendentes', 2);
  assert.deepEqual([p.chamadoId, p.codigo, p.versao, p.titulo, p.papeis, resto.length], [id, 'TAP-TI-001', '1.0', 'Portal', ['GESTOR'], 0]);
  const t = await ler(`/detalhe/${id}/tap`, 2);
  assert.equal((await acao(id, 2, 'assinar', { versaoId: t.versaoId, rodada: t.rodada, papel: 'GESTOR', decisao: 'APROVADO' })).status, 200);
  assert.equal((await ler('/contexto', 2)).contadores.assinaturas, 0);
  assert.deepEqual(await ler('/tap-pendentes', 2), []);
  const a = (await ler(`/detalhe/${id}/tap`, 2)).assinaturas.find(x => x.papel === 'GESTOR');
  assert.deepEqual([a.nome, a.decisao, a.minha], ['Bia Lima', 'APROVADO', true]);
});
test('versão anterior continua legível e não oferece ações; assinante só vê as suas versões', op, async () => {
  const id = await emAssinatura();
  for (const [q, papel] of [[1, 'SOLICITANTE'], [2, 'GESTOR'], [3, 'SUPERVISOR_TI'], [5, 'PATROCINADOR']]) {
    const t = await ler(`/detalhe/${id}/tap`, q);
    assert.equal((await acao(id, q, 'assinar', { versaoId: t.versaoId, rodada: t.rodada, papel, decisao: 'APROVADO' })).status, 200);
  }
  assert.equal((await acao(id, 3, 'nova-versao', { motivo: 'Mais escopo' })).status, 200);
  assert.deepEqual((await ler(`/detalhe/${id}/tap`, 3)).versao, '1.1');
  const velha = await ler(`/detalhe/${id}/tap?versao=0`, 3);
  assert.deepEqual([velha.versao, velha.status, velha.pode], ['1.0', 'APROVADO', []]);
  const doGestor = await ler(`/detalhe/${id}/tap`, 2);
  assert.deepEqual([doGestor.versao, doGestor.versoes.length], ['1.0', 1]);
  assert.equal((await get(`/detalhe/${id}/tap?versao=1`, 2)).status, 404);
  assert.equal((await get(`/detalhe/${id}/tap?versao=9`, 3)).status, 404);
});
test('detalhe do chamado traz o resumo do termo; outro tipo, null; pessoas sem e-mail', op, async () => {
  const id = await novo();
  assert.deepEqual((await ler(`/detalhe/${id}`, 1)).tap, { codigo: 'TAP-TI-001', versao: '1.0', status: 'EM_ELABORACAO' });
  await Pg.pool.query(`UPDATE tab_ti_chamado SET tipo = 'SUPORTE' WHERE id = $1`, [id]);
  assert.equal((await ler(`/detalhe/${id}`, 1)).tap, null);
  const l = await ler('/tap-pessoas', 1);
  assert.equal(l.length, 5);
  assert.deepEqual(l.find(p => p.id === 2), { id: 2, nome: 'Bia Lima', setor: 'RH' });
});
test('ações e edições da TI vão para a auditoria; as do solicitante não', op, async () => {
  const { registrar } = require('../services/auditoria');
  const id = await novo(); registrar.mock.resetCalls();
  await preencher(id, 1); await acao(id, 1, 'enviar');
  assert.equal(registrar.mock.callCount(), 0);
  const { revisoes } = await ler(`/detalhe/${id}/tap`, 3);
  await envia('PUT', `/detalhe/${id}/tap/secao`, 3, { secao: 'escopo', valor: { dentro: ['A'], fora: ['B'] }, revisao: revisoes.escopo });
  await acao(id, 3, 'devolver', { sugestoes: 'x' });
  assert.deepEqual(registrar.mock.calls.map(c => c.arguments[1].acao), ['TAP_EDITAR', 'TAP_DEVOLVER']);
});
test('dado que o banco não aceita vira 400, nunca 500', op, async () => {
  const id = await novo();
  await preencher(id, 1); await acao(id, 1, 'enviar');
  assert.equal((await acao(id, 3, 'devolver', { sugestoes: 'a\u0000b' })).status, 400);
  const { revisoes } = await ler(`/detalhe/${id}/tap`, 3);
  assert.equal((await envia('PUT', `/detalhe/${id}/tap/secao`, 3, { secao: 'escopo', valor: { dentro: ['\ud83d'], fora: ['B'] }, revisao: revisoes.escopo || 0 })).status, 400);
});
test('a TI só pode trocar o solicitante que perdeu o acesso', op, async () => {
  const id = await novo();
  const pode = async (quem) => (await ler(`/detalhe/${id}`, quem)).pode.includes('trocar-solicitante');
  assert.equal(await pode(3), false);
  await Pg.pool.query('UPDATE tab_intranet_usr SET ativo = FALSE WHERE id = 1');
  assert.equal(await pode(3), true);
  await Pg.pool.query('UPDATE tab_intranet_usr SET ativo = TRUE WHERE id = 1');
});
