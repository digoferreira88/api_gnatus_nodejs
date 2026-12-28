// Rotas dos chamados de TI de ponta a ponta: token, permissão, upload e download.
const { test, before, after, mock } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const T = require('./apoio/chamadoTeste');

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'chamados-'));
process.env.UPLOAD_DIR = DIR;
const op = { skip: T.pular };
let Pg, srv, base;
const token = (id, type = 'usuario') => ({ Authorization: `Bearer ${Buffer.from(JSON.stringify({ id, type })).toString('base64')}` });
const arquivos = () => fs.readdirSync(DIR, { recursive: true }).filter(f => path.extname(f));

if (T.ligado) {
  before(async () => {
    Pg = await T.abrir('t_chamado_rotas');
    mock.method(require('../services/chamadoEmail'), 'processar', async () => ({}));
    mock.method(require('../services/auditoria'), 'registrar', async () => {});
    await Pg.pool.query(`INSERT INTO tab_intranet_usr_franqueado (id, nome, email, senha, ativo) VALUES (3, 'Franq', 'f@x', 'x', true)`).catch(e => { throw new Error(`franqueado: ${e.message}`); });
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
  after(async () => { srv.close(); await Pg.pool.end(); fs.rmSync(DIR, { recursive: true, force: true }); });
}
const get = (rota, quem) => fetch(base + rota, { headers: token(...[].concat(quem)) });
const json = (verb, rota, quem, body) => fetch(base + rota, { method: verb, headers: { ...token(quem), 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
function form(rota, quem, dados, files = []) {
  const fd = new FormData();
  fd.append('dados', JSON.stringify(dados));
  for (const [nome, conteudo] of files) fd.append('arquivos', new Blob([conteudo]), nome);
  return fetch(base + rota, { method: 'POST', headers: token(quem), body: fd });
}
const pedido = () => ({ envioId: crypto.randomUUID(), tipo: 'SUPORTE', titulo: 'T', descricao: 'D', respostas: {} });

test('abre com anexo de nome acentuado e o devolve igual', op, async () => {
  const r = await form('/abrir', 1, pedido(), [['orçamento março.pdf', '%PDF-1']]);
  assert.equal(r.status, 200);
  const { id } = await r.json();
  const d = await (await get(`/detalhe/${id}`, 1)).json();
  const a = d.eventos[0].anexos[0];
  assert.equal(a.nome, 'orçamento março.pdf');
  const f = await get(`/anexo/${a.id}`, 1);
  assert.equal(f.headers.get('content-type'), 'application/pdf');
  assert.equal(f.headers.get('content-disposition'), `inline; filename*=UTF-8''${encodeURIComponent('orçamento março.pdf')}`);
  assert.equal(await f.text(), '%PDF-1');
  assert.equal((await get(`/anexo/${a.id}`, 2)).status, 404);
  assert.equal((await get(`/detalhe/${id}`, 2)).status, 404);
  assert.equal((await form(`/detalhe/${id}/mensagem`, 2, { texto: 'x' })).status, 404);
  assert.equal((await json('POST', `/detalhe/${id}/acao`, 2, { acao: 'cancelar' })).status, 404);
});
test('reenvio do mesmo formulário não deixa arquivo sobrando', op, async () => {
  const p = pedido(); const antes = arquivos().length;
  const a = await (await form('/abrir', 1, p, [['a.txt', 'x']])).json();
  const b = await (await form('/abrir', 1, p, [['a.txt', 'x']])).json();
  assert.equal(a.id, b.id);
  assert.equal(arquivos().length, antes + 1);
});
test('recusa tipo proibido, 6 arquivos e mais de 15 MB, sem deixar arquivo no disco', op, async () => {
  const antes = arquivos().length;
  const casos = [[['x.svg', '<svg/>']], [['x.html', 'x']], [['x.pdf.exe', 'x']], Array.from({ length: 6 }, (_, i) => [`${i}.txt`, 'x']), [['g.txt', Buffer.alloc(15 * 1024 * 1024 + 1)]]];
  for (const c of casos) {
    const r = await form('/abrir', 1, pedido(), c);
    assert.equal(r.status, 400, c[0][0]);
    assert.ok((await r.json()).message);
  }
  assert.equal((await form('/abrir', 1, { ...pedido(), titulo: '' }, [['a.txt', 'x']])).status, 400);
  assert.equal(arquivos().length, antes);
});
test('franqueado com o mesmo id de um atendente: 403; sem token: 401', op, async () => {
  assert.equal((await get('/contexto', [3, 'franqueado'])).status, 403);
  assert.equal((await get('/fila', [3, 'franqueado'])).status, 403);
  assert.equal((await fetch(`${base}/contexto`)).status, 401);
});
test('rotas da TI: 403 para usuário comum; 1036 e 0 passam', op, async () => {
  for (const r of ['/fila', '/usuarios', '/indicadores?de=2026-01-01&ate=2026-12-31', '/config']) {
    assert.equal((await get(r, 1)).status, 403, r);
    assert.equal((await get(r, 3)).status, 200, r);
    assert.equal((await get(r, 5)).status, 200, r);
  }
  assert.equal((await json('PUT', '/config', 1, { liberado: true, tipos: [] })).status, 403);
  assert.equal((await json('POST', '/detalhe/1/checklist', 1, { item: 'VPN', feito: true })).status, 403);
});
test('checklist e pedido de informação da TI vão para a auditoria', op, async () => {
  const { registrar } = require('../services/auditoria');
  const { id } = await (await form('/abrir', 1, { ...pedido(), tipo: 'ACESSO', respostas: { sistemas: ['VPN'] } })).json();
  registrar.mock.resetCalls();
  assert.equal((await json('POST', `/detalhe/${id}/checklist`, 3, { item: 'VPN', feito: false })).status, 200);
  assert.equal((await form(`/detalhe/${id}/mensagem`, 3, { texto: 'Qual filial?', aguardar: true })).status, 200);
  assert.equal((await form(`/detalhe/${id}/mensagem`, 1, { texto: 'Filial 01' })).status, 200);
  assert.deepEqual(registrar.mock.calls.map(c => [c.arguments[1].acao, c.arguments[1].entidadeId]), [['CHECKLIST', String(id)], ['AGUARDAR', String(id)]]);
});
test('tipos dizem quando o prazo é a data informada', op, async () => {
  const lista = await (await get('/tipos', 1)).json();
  const campo = (codigo) => lista.find(t => t.codigo === codigo).prazoDoCampo;
  assert.deepEqual([campo('DESLIGAMENTO'), campo('CHEGADA'), campo('ACESSO')], ['ultimo_dia', 'data_inicio', null]);
});
test('contexto e id malformado', op, async () => {
  const c = await (await get('/contexto', 1)).json();
  assert.deepEqual([c.atendeTI, c.liberado, c.setor], [false, true, 'FISCAL']);
  assert.equal((await get('/detalhe/abc', 1)).status, 404);
  assert.equal((await get('/detalhe/99999999999', 1)).status, 404);
  assert.equal((await fetch(`${base}/abrir`, { method: 'POST', headers: token(1), body: (() => { const f = new FormData(); f.append('dados', '{'); return f; })() })).status, 400);
});
