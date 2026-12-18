// Cliente HTTP do REST de inclusão de cliente do Diego (services/protheusClienteRest.js):
// caminho, autenticação, leitura da resposta e montagem do corpo. fetch falso.
// Rodar:  npm test

const test = require('node:test');
const assert = require('node:assert/strict');
const C = require('../services/protheusClienteRest');

const ENV = { PROTHEUS_API_URL: 'http://h/rest/', PROTHEUS_API_USER: 'u', PROTHEUS_API_PASS: 'p' };
const resposta = (status, corpo) => ({ status, text: async () => (typeof corpo === 'string' ? corpo : JSON.stringify(corpo)) });
function fetchFalso(respostas) {
  const chamadas = [];
  const fn = async (url, opts) => {
    chamadas.push({ url, opts });
    const r = respostas[Math.min(chamadas.length - 1, respostas.length - 1)];
    if (r instanceof Error) throw r;
    return r;
  };
  fn.chamadas = chamadas;
  return fn;
}
const op = (fetch, env = ENV) => ({ fetch, env, esperaRetryMs: 0, timeoutMs: 1000 });

test('CRIADO e JA_EXISTIA são OK com o código', () => {
  assert.deepEqual(C.interpretar({ http: 200, corpo: { status: 'CRIADO', cliente: { codigo: '012345', loja: '01' } } }),
    { resultado: 'OK', codigo: '012345', loja: '01', mensagem: 'CRIADO' });
  assert.equal(C.interpretar({ http: 200, corpo: { status: 'JA_EXISTIA', cliente: { codigo: '000777', loja: '01' } } }).codigo, '000777');
});

test('422 junta as inconsistências', () => {
  const r = C.interpretar({ http: 422, corpo: { status: 'REJEITADO', inconsistencias: [
    { campo: 'A1_PFISICA', mensagem: 'RG obrigatório' }, { campo: 'A1_BAIRRO', mensagem: 'vazio' }] } });
  assert.deepEqual(r, { resultado: 'REJEITADO', codigo: '', loja: '', mensagem: 'A1_PFISICA: RG obrigatório; A1_BAIRRO: vazio' });
});

test('404 (REST ainda não publicado), 503, rede e config são INDISPONIVEL', () => {
  assert.deepEqual(C.interpretar({ http: 404, corpo: null }),
    { resultado: 'INDISPONIVEL', codigo: '', loja: '', mensagem: 'REST de cliente não encontrado (404)' });
  for (const r of [{ http: 503 }, { http: 0, erro: 'REDE' }, { http: 0, erro: 'TIMEOUT' }, { http: 0, erro: 'CONFIG' }]) {
    assert.equal(C.interpretar(r).resultado, 'INDISPONIVEL');
  }
});

test('200 sem código do cliente não é OK', () => {
  assert.equal(C.interpretar({ http: 200, corpo: { status: 'CRIADO' } }).resultado, 'INDISPONIVEL');
});

test('usa o path padrão /Cliente/incluir e Basic auth', async () => {
  const f = fetchFalso([resposta(200, { status: 'CRIADO', cliente: { codigo: '1', loja: '01' } })]);
  const r = await C.incluirCliente({ a: 1 }, op(f));
  assert.equal(r.http, 200);
  assert.equal(f.chamadas[0].url, 'http://h/rest/Cliente/incluir');
  assert.equal(f.chamadas[0].opts.headers.Authorization, 'Basic ' + Buffer.from('u:p').toString('base64'));
  assert.deepEqual(JSON.parse(f.chamadas[0].opts.body), { a: 1 });
});

test('path pode ser trocado por PROTHEUS_API_PATH_CLIENTE', async () => {
  const f = fetchFalso([resposta(200, {})]);
  await C.incluirCliente({}, op(f, { ...ENV, PROTHEUS_API_PATH_CLIENTE: '/zCliente/incluir' }));
  assert.equal(f.chamadas[0].url, 'http://h/rest/zCliente/incluir');
});

test('503 repete uma vez', async () => {
  const f = fetchFalso([resposta(503, ''), resposta(200, { status: 'CRIADO', cliente: { codigo: '1', loja: '01' } })]);
  const r = await C.incluirCliente({}, op(f));
  assert.equal(r.tentativas, 2);
  assert.equal(r.http, 200);
});

test('corpo do pedido ao REST', () => {
  assert.deepEqual(C.payload({ cliente: { cgc: '52998224725', nome: 'Ana' } }, { simular: true }),
    { filial: '01', simular: true, origem: 'SHOPIFY_B2C', usuario: 'intranet', cliente: { cgc: '52998224725', nome: 'Ana' } });
});

// Simulando, o Protheus valida e não cria: não há código para devolver.
test('simulação aceita sem código de cliente', () => {
  const r = C.interpretar({ http: 200, corpo: { status: 'CRIADO' } }, { simular: true });
  assert.deepEqual([r.resultado, r.codigo], ['OK', '']);
  assert.equal(C.interpretar({ http: 200, corpo: { status: 'CRIADO' } }).resultado, 'INDISPONIVEL');
  assert.equal(C.interpretar({ http: 200, corpo: null }, { simular: true }).resultado, 'INDISPONIVEL');
  assert.equal(C.interpretar({ http: 422, corpo: { status: 'REJEITADO' } }, { simular: true }).resultado, 'REJEITADO');
});
