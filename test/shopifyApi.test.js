// Testes do cliente da Admin API do Shopify por loja (services/shopifyApi.js):
// cada loja lê as próprias variáveis do .env e guarda o próprio token.
// Rodar:  npm test

const test = require('node:test');
const assert = require('node:assert/strict');

const CAMINHO = require.resolve('../services/shopifyApi');
const ENV_LIMPO = {
  SHOPIFY_SHOP: 'loja-b2b.myshopify.com', SHOPIFY_CLIENT_ID: 'id-b2b', SHOPIFY_CLIENT_SECRET: 'sec-b2b',
  SHOPIFY_TOKEN: '', SHOPIFY_B2C_SHOP: '', SHOPIFY_B2C_CLIENT_ID: '', SHOPIFY_B2C_CLIENT_SECRET: '', SHOPIFY_B2C_TOKEN: ''
};

// Módulo novo a cada teste: o cache de token vive no módulo.
function fresco(env = {}) {
  Object.assign(process.env, ENV_LIMPO, env);
  delete require.cache[CAMINHO];
  return require(CAMINHO);
}

function resposta(corpo) {
  return {
    ok: true, status: 200,
    headers: { get: (h) => (h === 'X-Shopify-API-Version' ? '2026-07' : null) },
    text: async () => JSON.stringify(corpo),
    json: async () => corpo
  };
}

function instalarFetch() {
  const chamadas = [];
  globalThis.fetch = async (url, opts) => {
    chamadas.push({ url, opts });
    if (url.endsWith('/admin/oauth/access_token')) {
      return resposta({ access_token: `tk-${new URL(url).host}`, expires_in: 86399 });
    }
    return resposta({ data: { shop: { name: 'x' } } });
  };
  return chamadas;
}

const fetchOriginal = globalThis.fetch;
test.afterEach(() => { globalThis.fetch = fetchOriginal; });

test('loja b2c lê SHOPIFY_B2C_SHOP e limpa protocolo e barra', () => {
  const Api = fresco({ SHOPIFY_B2C_SHOP: 'https://ri01cu-za.myshopify.com/' });
  assert.equal(Api.loja('b2c').SHOP(), 'ri01cu-za.myshopify.com');
});

test('loja b2c não fica configurada com credencial só da B2B', () => {
  const Api = fresco();
  assert.equal(Api.loja('b2b').configurado(), true);
  assert.equal(Api.loja('b2c').configurado(), false);
});

test('cada loja pede e guarda o próprio token', async () => {
  const Api = fresco({ SHOPIFY_B2C_SHOP: 'ri01cu-za.myshopify.com', SHOPIFY_B2C_CLIENT_ID: 'id-b2c', SHOPIFY_B2C_CLIENT_SECRET: 'sec-b2c' });
  const chamadas = instalarFetch();
  await Api.loja('b2b').gql('{ shop { name } }');
  await Api.loja('b2c').gql('{ shop { name } }');
  await Api.loja('b2c').gql('{ shop { name } }');
  const tokens = chamadas.filter((c) => c.url.endsWith('/admin/oauth/access_token'));
  assert.deepEqual(tokens.map((c) => new URL(c.url).host), ['loja-b2b.myshopify.com', 'ri01cu-za.myshopify.com']);
  assert.deepEqual(JSON.parse(tokens[1].opts.body).client_id, 'id-b2c');
  const ultima = chamadas.at(-1);
  assert.equal(new URL(ultima.url).host, 'ri01cu-za.myshopify.com');
  assert.equal(ultima.opts.headers['X-Shopify-Access-Token'], 'tk-ri01cu-za.myshopify.com');
});

test('loja desconhecida dá erro', () => {
  const Api = fresco();
  assert.throws(() => Api.loja('xyz'), /loja desconhecida: xyz/);
});

test('o topo do módulo continua sendo a B2B', () => {
  const Api = fresco();
  assert.equal(Api.SHOP(), 'loja-b2b.myshopify.com');
  assert.equal(Api.SHOP(), Api.loja('b2b').SHOP());
  assert.deepEqual(Api.LOJAS, ['b2b', 'b2c']);
});

test('diagnóstico da B2C cita as variáveis com o prefixo da loja', () => {
  const Api = fresco({ SHOPIFY_B2C_CLIENT_ID: 'id-b2c' });
  assert.match(Api.loja('b2c').diagnosticoToken(), /SHOPIFY_B2C_CLIENT_SECRET/);
});
