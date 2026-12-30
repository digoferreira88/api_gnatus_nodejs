// test/nfsePendentes.test.js — aba "Pendentes no Protheus": NFS-e do Asaas que não entraram e o
// botão que pede ao Protheus para gravar. Protheus de mentira (servidor local); nada sai do computador.
process.env.TZ = 'UTC';                       // relógio da VPS
const http = require('node:http');
const test = require('node:test');
const assert = require('node:assert');
process.env.PROTHEUS_API_USER = 'integracao';
process.env.PROTHEUS_API_PASS = 'segredo-teste';
process.env.NFSE_PENDENTES = '1';
const N = require('../services/nfsePendentes');
const ORIGINAL = { ...N.FONTE };

const AGORA = new Date('2026-12-30T13:30:00Z');   // 10:30 em Brasília
const LINHA = { id: '5/11 ', tipo: 'NOTA', aceita_envio: 'S', nfse: '275 ', emissao: '20261229', cliente: 'INSTITUTO FICTICIO LTDA ', documento: '12345678000195', valor: 79.9,
  codigo: 'CLIENTE', motivo: 'o cliente não tem cadastro', resolver: 'cadastre o cliente com o CNPJ da nota', diferencas: '', desde: '20261229 17:25:00' };
const estado = { linhas: [], conferida: '20261230 10:28:00', login: 'ana.exemplo', permissoes: [16004], erroSql: null };
const auditoria = [];
const app = { services: {
  Protheus: { connectAndQuery: async (sql, p) => {
    if (/SYS_USR/.test(sql)) return estado.login ? [{ login: estado.login }] : [];
    if (estado.erroSql) throw new Error(estado.erroSql);
    if (sql === 'SAIU') { estado.pediuSaiu = p; return estado.saiu ? [estado.saiu] : []; }
    return sql === 'LISTA' ? (estado.depois && estado.leituras++ ? estado.depois : estado.linhas) : [{ conferida: estado.conferida }];
  } },
  Pg: { connectAndQuery: async (sql, p) => {
    if (/tab_intranet_usr_permissoes/.test(sql)) { const aceitas = [0, ...Object.entries(p).filter(([k]) => /^p\d/.test(k)).map(([, v]) => v)]; return estado.permissoes.some((x) => aceitas.includes(x)) ? [{ ok: 1 }] : []; }
    if (/tab_auditoria/.test(sql)) auditoria.push(p);
    return [];
  } }
} };

let responder, pedidos = [];
const servidor = http.createServer((req, res) => {
  let corpo = ''; req.on('data', (d) => { corpo += d; });
  req.on('end', () => { pedidos.push({ url: req.url, metodo: req.method, auth: req.headers.authorization, corpo: JSON.parse(corpo) }); responder(res); });
});
const json = (status, corpo) => (res) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(typeof corpo === 'string' ? corpo : JSON.stringify(corpo)); };
const user = { id: 1, nome: 'Ana Exemplo', codigoProtheus: '000011' };
const enviar = (extra = {}) => N.enviar(app, { id: '5/11', user, tempoMs: 5000, descansoMs: 40, ...extra });

test.before(async () => {
  await new Promise((ok) => servidor.listen(0, '127.0.0.1', ok));
  process.env.PROTHEUS_ESPELHO_URL = `http://127.0.0.1:${servidor.address().port}/rest`;
});
test.after(() => { servidor.closeAllConnections(); servidor.close(); });
test.beforeEach(async () => {
  await N.livre();
  N.FONTE.lista = 'LISTA'; N.FONTE.conferida = 'CONFERIDA'; N.FONTE.saiu = 'SAIU'; process.env.NFSE_PENDENTES = '1';
  Object.assign(estado, { linhas: [{ ...LINHA }], conferida: '20261230 10:28:00', login: 'ana.exemplo', permissoes: [16004], erroSql: null, saiu: null, pediuSaiu: null, depois: null, leituras: 0 });
  auditoria.length = 0; pedidos = []; responder = json(200, { resultado: 'GRAVADA', id: '5/11', nfse: '275', nota: '4/000275' });
});

// ---------- lista ----------
test('a aba nasce desligada, e não liga sem a chave ou sem a tabela do Protheus', () => {
  assert.equal(N.ligada(), true);
  delete process.env.NFSE_PENDENTES; assert.equal(N.ligada(), false);
  process.env.NFSE_PENDENTES = '1'; N.FONTE.lista = null; assert.equal(N.ligada(), false);
});

test('a linha sai limpa, com quem resolve e a frase pronta', async () => {
  const r = await N.listar(app, { agora: AGORA });
  assert.deepEqual(r.docs, [{ id: '5/11', cancelada: false, aceitaEnvio: true, nfse: '275', emissao: '2026-12-29', cliente: 'INSTITUTO FICTICIO LTDA', documento: '12345678000195', valor: 79.9,
    motivo: 'O cliente não tem cadastro.', resolver: 'Cadastre o cliente com o CNPJ da nota.', quem: 'Cadastro', diferencas: [], desde: '2026-12-29' }]);
  assert.equal(r.conferidaEm, '2026-12-30T13:28:00.000Z');   // 10:28 em Brasília
  assert.equal(r.atrasada, false);
});

test('quem resolve sai do motivo; o que não se conhece fica com a TI', async () => {
  const de = async (codigo, tipo = 'NOTA') => { estado.linhas = [{ ...LINHA, codigo, tipo }]; return (await N.listar(app, { agora: AGORA })).docs[0].quem; };
  assert.deepEqual([await de('CLIENTE'), await de('PRODUTO'), await de('DIFERENTE_DA_NOTA'), await de('NUMERO_OCUPADO'), await de('MATA920_RECUSOU'), await de('NOVO'), await de('CLIENTE', 'CANCELAMENTO'), await de('EM_ANDAMENTO'), await de('SEM_XML'), await de('SITUACAO')],
    ['Cadastro', 'Cadastro', 'Fiscal', 'Faturamento', 'TI', 'TI', 'TI', '', '', '']);
});

test('falha da rotina vira aviso, fora da contagem; cancelamento nunca aceita envio; a mais antiga vem primeiro', async () => {
  estado.linhas = [{ ...LINHA, id: '5/12', desde: '20261230 09:00:00' }, { ...LINHA, id: '5/9', tipo: 'CANCELAMENTO', aceita_envio: 'S', desde: '20261228 09:00:00' }, { ...LINHA, id: '', tipo: 'ROTINA', motivo: 'o portal nacional não respondeu', resolver: 'aguarde a próxima tentativa' }];
  const r = await N.listar(app, { agora: AGORA });
  assert.deepEqual(r.docs.map((d) => [d.id, d.aceitaEnvio]), [['5/9', false], ['5/12', true]]);
  assert.deepEqual(r.avisos, ['O portal nacional não respondeu. Aguarde a próxima tentativa.']);
});

test('diferenças chegam como lista, em JSON ou uma por linha', async () => {
  estado.linhas = [{ ...LINHA, diferencas: '["ISS na nota: 25,00","No Protheus: 37,50"]' }, { ...LINHA, id: '5/12', diferencas: 'ISS\r\n PIS ' }];
  assert.deepEqual((await N.listar(app, { agora: AGORA })).docs.map((d) => d.diferencas), [['ISS na nota: 25,00', 'No Protheus: 37,50'], ['ISS', 'PIS']]);
});

test('conferência com mais de 15 minutos, ou sem hora, conta como atrasada', async () => {
  const em = async (c) => { estado.conferida = c; return (await N.listar(app, { agora: AGORA })).atrasada; };
  assert.deepEqual([await em('20261230 10:15:00'), await em('20261230 10:14:59'), await em(''), await em('        ')], [false, true, true, true]);
});

test('clique sem resultado: a linha diz isso no lugar do motivo antigo, e depois de 10 minutos manda avisar a TI', async () => {
  const em = async (h) => { estado.linhas = [{ ...LINHA, diferencas: 'ISS', envio_sem_resultado: h }]; const d = (await N.listar(app, { agora: AGORA })).docs[0]; return [d.motivo, d.resolver, d.quem, d.diferencas.length]; };
  assert.deepEqual(await em('20261230 10:21:00'), ['O envio das 10:21 ainda não tem resultado.', 'A rotina confere em até 10 minutos.', '', 0]);
  assert.deepEqual(await em('20261230 10:19:00'), ['O envio das 10:19 ainda não tem resultado.', 'A rotina confere em até 10 minutos. Avise a TI.', 'TI', 0]);
  assert.match((await em('20261229 18:05:00'))[0], /^O envio de 29\/12 às 18:05 ainda/);
  assert.equal((await em(''))[0], 'O cliente não tem cadastro.');
});

test('nota ainda não lida pela rotina: valor vazio, não zero', async () => {
  estado.linhas = [{ ...LINHA, emissao: '', cliente: '', documento: '', valor: 0 }];
  const [d] = (await N.listar(app, { agora: AGORA })).docs; assert.deepEqual([d.valor, d.emissao, d.cliente], [null, '', '']);
});

test('nota que saiu da lista: diz se entrou ou se foi cancelada; se ainda está na lista, não diz nada', async () => {
  const saiu = async (id) => (await N.listar(app, { agora: AGORA, id })).saiu;
  assert.equal(await saiu('5/11'), null); assert.equal(estado.pediuSaiu, null);
  estado.linhas = []; estado.saiu = { nota: '4/000275 ', codigo: '' }; assert.deepEqual(await saiu('5/11'), { nota: '4/000275', cancelada: false }); assert.deepEqual(estado.pediuSaiu, { id: '5/11' });
  estado.saiu = { nota: '', codigo: 'CANCELADA' }; assert.deepEqual(await saiu('5/11'), { nota: '', cancelada: true });
  estado.saiu = null; assert.equal(await saiu('5/11'), null); assert.equal(await saiu("5/11' OR 1=1"), null);
});

test('as consultas são as da tabela do Protheus, só leitura e cedendo a vez', () => {
  for (const s of Object.values(ORIGINAL)) { assert.match(s, /^SET DEADLOCK_PRIORITY LOW; SET LOCK_TIMEOUT 5000; SELECT /); assert.match(s, /FROM dbo\.ZEP010 WHERE ZEP_FILIAL='01'/); assert.doesNotMatch(s, /NOLOCK|UPDATE|INSERT|DELETE /i); }
});

// ---------- envio ----------
test('grava: manda id e login de quem clicou, com o usuário de integração, e a linha sai', async () => {
  const r = await enviar();
  assert.deepEqual(pedidos, [{ url: '/rest/gnatus/espelhonfse/v1/enviar', metodo: 'POST', auth: 'Basic ' + Buffer.from('integracao:segredo-teste').toString('base64'), corpo: { id: '5/11', login: 'ana.exemplo' } }]);
  assert.deepEqual([r.resultado, r.tipo, r.message, r.relerEm], ['GRAVADA', 'success', 'NFS-e 275 gravada no Protheus como nota 4/000275.', 0]);
  assert.equal(auditoria.length, 1); assert.doesNotMatch(JSON.stringify(auditoria), /segredo-teste/);
});

for (const [nome, status, corpo, resultado, texto, relerEm] of [
  ['já existia', 200, { resultado: 'JA_EXISTIA', nota: '4/000275' }, 'JA_EXISTIA', /já estava no Protheus, na nota 4\/000275/, 0],
  ['cancelada', 200, { resultado: 'CANCELADA' }, 'CANCELADA', /foi cancelada e não precisa entrar/, 0],
  ['ainda falta', 200, { resultado: 'PENDENTE', motivo: 'nenhum produto corresponde ao serviço da nota', resolver: 'cadastre o produto' }, 'PENDENTE', /^A NFS-e 275 ainda não entrou: nenhum produto corresponde ao serviço da nota\. Cadastre o produto\.$/, 0],
  ['recebida', 202, { resultado: 'RECEBIDA' }, 'RECEBIDA', /aparece aqui em alguns minutos/, 30],
  ['login que o Protheus não aceita', 403, { codigo: 'LOGIN_INVALIDO' }, 'LOGIN_INVALIDO', /^Seu login do Protheus não foi encontrado ou está bloqueado\. Fale com a TI\.$/, 0],
  ['usuário de integração sem acesso', 403, { codigo: 'SEM_PERMISSAO' }, 'SEM_ACESSO', /não autorizou a intranet.*Avise a TI/, 0],
  ['sem servidor com a rotina', 503, { codigo: 'SEM_ROTINA' }, 'INDISPONIVEL', /não está disponível para envio agora\. A NFS-e 275 não foi enviada/, 0],
  ['sem a lista', 503, { codigo: 'SEM_LISTA' }, 'INDISPONIVEL', /não foi enviada/, 0],
  ['503 de outra origem', 503, 'fora do ar', 'INCERTO', /Não deu para confirmar/, 60],
  ['com diferenças', 200, { resultado: 'PENDENTE', codigo: 'DIFERENTE_DA_NOTA', motivo: 'impostos diferentes', resolver: 'o Fiscal confere', diferencas: ['valor do ISS: nota 4,00, Protheus 2,40', 'PIS'] }, 'PENDENTE', /O Fiscal confere\. Diferenças: valor do ISS: nota 4,00, Protheus 2,40; PIS\./, 0],
  ['saiu da lista', 404, { resultado: 'NAO_PENDENTE' }, 'NAO_PENDENTE', /não está mais pendente/, 0],
  ['serviço não instalado', 404, { errorMessage: 'rota inexistente' }, 'FALHA', /O envio da NFS-e 275 falhou/, 0],
  ['erro do Protheus: a nota pode ter entrado', 500, { codigo: 'TEMPO_ESGOTADO', mensagem: 'tecnica 12345678000195' }, 'INCERTO', /^Não deu para confirmar/, 60],
  ['rotina abortada', 500, { codigo: 'ROTINA_ABORTADA' }, 'INCERTO', /Não deu para confirmar/, 60],
  ['200 sem o corpo esperado', 200, '<html>ok</html>', 'INCERTO', /Não deu para confirmar/, 60],
  ['200 de outra nota', 200, { resultado: 'GRAVADA', id: '5/99', nota: '4/000999' }, 'INCERTO', /Não deu para confirmar/, 60],
  ['porta de entrada cansou de esperar', 504, 'timeout', 'INCERTO', /Não deu para confirmar/, 60]
]) test(`resposta do Protheus: ${nome}`, async () => {
  responder = json(status, corpo);
  const r = await enviar();
  assert.equal(r.resultado, resultado); assert.match(r.message, texto); assert.equal(r.relerEm, relerEm);
  assert.equal(pedidos.length, 1, 'nunca repete a chamada');
});

test('a resposta foi só daquele clique: a linha guarda outro motivo, então avisa que a correção não foi conferida', async () => {
  responder = json(200, { resultado: 'PENDENTE', codigo: 'EM_ANDAMENTO', motivo: 'outra nota está sendo enviada', resolver: 'aguarde um minuto' });
  assert.match((await enviar()).message, /Aguarde um minuto\. A correção ainda não foi conferida\.$/);
  estado.leituras = 0; estado.depois = [{ ...LINHA, codigo: 'EM_ANDAMENTO' }];   // a linha passou a guardar o mesmo código
  assert.doesNotMatch((await enviar()).message, /ainda não foi conferida/);
});

test('sem resposta no prazo: não confirma, não repete e segura novos envios por um tempo', async () => {
  responder = () => {};
  const r = await enviar({ tempoMs: 80, descansoMs: 150 });
  assert.equal(r.resultado, 'INCERTO'); assert.equal(pedidos.length, 1);
  await assert.rejects(enviar(), { status: 409 });
  await N.livre(); responder = json(200, { resultado: 'GRAVADA', nota: '4/000275' });
  assert.equal((await enviar()).resultado, 'GRAVADA');
});

test('cabeçalho chega e o corpo trava: também não confirma', async () => {
  responder = (res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.write('{"resul'); };
  assert.equal((await enviar({ tempoMs: 100 })).resultado, 'INCERTO');
});

test('Protheus fora do ar: o pedido nem chegou, então é falha, não dúvida', async () => {
  const s = http.createServer(); await new Promise((ok) => s.listen(0, '127.0.0.1', ok)); const { port } = s.address(); await new Promise((ok) => s.close(ok));
  const antes = process.env.PROTHEUS_ESPELHO_URL; process.env.PROTHEUS_ESPELHO_URL = `http://127.0.0.1:${port}/rest`;
  try { assert.equal((await enviar()).resultado, 'FALHA'); } finally { process.env.PROTHEUS_ESPELHO_URL = antes; }
});

test('dois cliques juntos, ou duas pessoas: uma chamada só', async () => {
  let soltar; responder = (res) => { soltar = () => json(200, { resultado: 'GRAVADA', nota: '4/000275' })(res); };
  const a = enviar({ tempoMs: 3000 }), b = enviar({ user: { ...user, id: 2 } });
  await assert.rejects(b, { status: 409, message: /outro envio/i });
  while (!soltar) await new Promise((ok) => setTimeout(ok, 5));
  soltar(); assert.equal((await a).resultado, 'GRAVADA'); assert.equal(pedidos.length, 1);
});

test('nada é chamado: sem código do Protheus, sem login, id estranho, desligada', async () => {
  await assert.rejects(enviar({ user: { ...user, codigoProtheus: '' } }), { status: 400, message: /código do Protheus/ });
  estado.login = ''; await assert.rejects(enviar(), { status: 400, message: /código do Protheus/ }); estado.login = 'ana.exemplo';
  for (const id of ['', '5', "5/11' OR 1=1", undefined, { a: 1 }]) await assert.rejects(enviar({ id }), { status: 400 });
  delete process.env.NFSE_PENDENTES; await assert.rejects(enviar(), { status: 404 });
  assert.equal(pedidos.length, 0);
});

test('nada é chamado: nota fora da lista ou que não aceita envio; lista ilegível não vira "não está pendente"', async () => {
  estado.linhas = []; assert.equal((await enviar()).resultado, 'NAO_PENDENTE');
  estado.linhas = [{ ...LINHA, tipo: 'CANCELAMENTO' }]; await assert.rejects(enviar(), { status: 409 });
  estado.erroSql = 'connection timeout'; await assert.rejects(enviar(), { status: 503 });
  assert.equal(pedidos.length, 0);
});

// ---------- rotas ----------
const rota = (nome) => require(`../resources/fiscal/fiscal.${nome}`)(app);
const chamar = (r, req = {}) => new Promise((ok, no) => {
  const s = { status: 200 }, res = { status(c) { s.status = c; return res; }, json(x) { s.corpo = x; ok(s); return res; } };
  const q = { user: [{ ID: 1, NOME: 'Ana Exemplo', CODIGO_PROTHEUS: '000011' }], query: {}, body: {}, headers: {}, ...req }, fila = [...r.middlewares, r.handler];
  const passo = (i) => Promise.resolve(fila[i](q, res, () => passo(i + 1))).catch(no); passo(0);
});

test('16004 vê e envia; 16001 vê sem enviar; sem nenhuma das duas não vê', async () => {
  const ver = rota('nfse-pendentes'), mandar = rota('nfse-pendentes-enviar');
  estado.permissoes = [16004]; let r = await chamar(ver); assert.deepEqual([r.status, r.corpo.podeEnviar, r.corpo.semCodigo], [200, true, false]);
  assert.equal((await chamar(mandar, { body: { id: '5/11' } })).status, 200);
  estado.permissoes = [16001]; r = await chamar(ver); assert.deepEqual([r.status, r.corpo.podeEnviar], [200, false]);
  assert.equal((await chamar(mandar, { body: { id: '5/11' } })).status, 403);
  estado.permissoes = [8001]; assert.equal((await chamar(ver)).status, 403);
  assert.equal(pedidos.length, 1);
});

test('só com a 16004 a API recusa a Fila, as Emitidas, emitir e informar chave', async () => {
  for (const nome of ['nfse-fila', 'nfse-emitidas', 'nfse-emitir', 'nfse-informar-chave', 'nfse-writeback']) assert.equal((await chamar(rota(nome))).status, 403, nome);
});

test('leitura que falha responde erro, nunca lista vazia; desligada responde ligada=false sem ler', async () => {
  estado.erroSql = 'connection timeout'; const r = await chamar(rota('nfse-pendentes'));
  assert.equal(r.status, 503); assert.match(r.corpo.message, /Não foi possível ler as pendências/); assert.equal(r.corpo.docs, undefined);
  delete process.env.NFSE_PENDENTES; assert.deepEqual((await chamar(rota('nfse-pendentes'))).corpo.ligada, false);
});
