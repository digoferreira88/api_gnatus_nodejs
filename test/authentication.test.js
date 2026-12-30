// test/authentication.test.js — a intranet só aceita token de usuário interno. Os tipos do projeto
// legado (franqueado, motorista, eco_camarote) tinham ids de outras tabelas e herdariam as
// permissões do usuário interno de mesmo número.
process.env.JWT_SECRET = 'segredo-so-de-teste-com-mais-de-32-caracteres';
const test = require('node:test');
const assert = require('node:assert');
const Jwt = require('../services/jwt')();

const consultas = [];
const ANA = { ID: 10, NOME: 'Ana' };
const qualquer = async (sql, p) => { consultas.push(sql); return p.id === 10 || p[0] === 10 ? [ANA] : []; };
const app = { services: { Jwt, Pg: { connectAndQuery: qualquer }, Mysql: { queryOne: qualquer } } };
const autenticar = require('../middlewares/authentication')(app);
const pedir = (token) => new Promise((ok) => {
  const req = { headers: token ? { authorization: `Bearer ${token}` } : {} };
  const res = { status: (s) => ({ send: () => ok({ status: s, req }) }) };
  autenticar(req, res, () => ok({ status: 200, req }));
});

test('usuário interno ativo entra; id que não existe não entra', async () => {
  const r = await pedir(Jwt.generate({ id: 10, type: 'usuario' }));
  assert.deepEqual([r.status, r.req.user], [200, [ANA]]);
  assert.equal((await pedir(Jwt.generate({ id: 11, type: 'usuario' }))).status, 401);
});

test('os tipos legados, sem tipo ou tipo desconhecido: 401, sem consultar banco nenhum', async () => {
  for (const type of ['franqueado', 'motorista', 'eco_camarote', undefined, 'outro']) {
    consultas.length = 0;
    const r = await pedir(Jwt.generate({ id: 10, type }));
    assert.deepEqual([r.status, consultas.length], [401, 0], String(type));
  }
});

test('sem token, token adulterado ou assinado com outra chave: 401', async () => {
  const outro = require('jsonwebtoken').sign({ id: 10, type: 'usuario' }, 'x'.repeat(40));
  for (const t of [null, 'lixo', outro]) assert.equal((await pedir(t)).status, 401);
});
