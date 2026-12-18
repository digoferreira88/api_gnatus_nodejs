// Ciclo do fluxo de pedidos por loja (services/shopifyPedidoCiclo.js): chaves do .env
// de cada loja, recusas (sem credencial, desligado, sem corte, ciclo em andamento) e
// simulação forçada na rodada manual com a loja desligada. Tudo dublado. Rodar:  npm test

const test = require('node:test');
const assert = require('node:assert/strict');
const Ciclo = require('../services/shopifyPedidoCiclo');
const Fluxo = require('../services/shopifyPedidoFluxo');
const Pedidos = require('../services/shopifyPedidos');
const Alertas = require('../services/shopifyPedidoAlertas');
const Api = require('../services/shopifyApi');

const servicos = { Pg: {}, Protheus: {} };

function dublar(t, { listar = async () => [], configurado = true } = {}) {
  t.mock.method(Api, 'loja', () => ({ configurado: () => configurado }));
  t.mock.method(Pedidos, 'listarDesde', listar);
  t.mock.method(Fluxo, 'registrar', async (s, loja, p) => ({ jaExistia: false, orderNumber: p.number, status: 'aprovado' }));
  t.mock.method(Fluxo, 'reavaliarPendentes', async () => ({ reavaliados: 0, mudaram: 0 }));
  t.mock.method(Fluxo, 'cadastrarPendentes', async () => ({ tentados: 0 }));
  t.mock.method(Fluxo, 'enviarAprovados', async () => ({ enviados: 0, simulados: 0 }));
  t.mock.method(Fluxo, 'conciliar', async () => ({ confirmados: 0 }));
  t.mock.method(Alertas, 'enviarPendentes', async () => ({ enviados: 0 }));
}

test('padrão: desligado, simulando, sem corte', () =>
  assert.deepEqual(Ciclo.config('b2c', {}), { ativo: false, simular: true, corte: null, cadastroAtivo: false }));

test('chaves da B2C', () =>
  assert.deepEqual(Ciclo.config('b2c', { SHOPIFY_B2C_PEDIDOS_ATIVO: '1', SHOPIFY_B2C_PEDIDOS_SIMULAR: '0', SHOPIFY_B2C_PEDIDOS_CORTE: '1003', SHOPIFY_B2C_CADASTRO_ATIVO: '1' }),
    { ativo: true, simular: false, corte: 1003, cadastroAtivo: true }));

test('a B2B não lê as chaves da B2C', () => {
  assert.equal(Ciclo.config('b2b', { SHOPIFY_B2C_PEDIDOS_ATIVO: '1' }).ativo, false);
  assert.equal(Ciclo.config('b2b', { SHOPIFY_B2C_CADASTRO_ATIVO: '1', SHOPIFY_PEDIDOS_ATIVO: '1' }).cadastroAtivo, false);
  assert.equal(Ciclo.config('b2b', { SHOPIFY_PEDIDOS_CORTE: '1107' }).corte, 1107);
});

test('corte inválido vira null', () => assert.equal(Ciclo.config('b2c', { SHOPIFY_B2C_PEDIDOS_CORTE: 'abc' }).corte, null));

test('loja sem credencial não roda', async (t) => {
  dublar(t, { configurado: false });
  const r = await Ciclo.rodar(servicos, 'b2c', { manual: true, env: { SHOPIFY_B2C_PEDIDOS_CORTE: '1001' } });
  assert.equal(r.pulado, 'loja sem credencial no .env');
});

test('desligada não roda pelo agendador', async (t) => {
  dublar(t);
  const r = await Ciclo.rodar(servicos, 'b2c', { env: { SHOPIFY_B2C_PEDIDOS_CORTE: '1001' } });
  assert.equal(r.pulado, 'desligado');
  assert.equal(Pedidos.listarDesde.mock.calls.length, 0);
});

test('sem corte não roda', async (t) => {
  dublar(t);
  const r = await Ciclo.rodar(servicos, 'b2c', { manual: true, env: { SHOPIFY_B2C_PEDIDOS_ATIVO: '1' } });
  assert.equal(r.pulado, 'defina SHOPIFY_B2C_PEDIDOS_CORTE: o primeiro pedido a integrar');
});

test('manual com a loja desligada só simula', async (t) => {
  dublar(t, { listar: async () => [{ number: 1050 }] });
  const r = await Ciclo.rodar(servicos, 'b2c', { manual: true, env: { SHOPIFY_B2C_PEDIDOS_CORTE: '1001', SHOPIFY_B2C_PEDIDOS_SIMULAR: '0' } });
  assert.equal(r.simular, true);
  assert.equal(Fluxo.enviarAprovados.mock.calls[0].arguments[2].simular, true);
  assert.deepEqual(r.novos, [{ numero: 1050, status: 'aprovado' }]);
  assert.equal(Fluxo.registrar.mock.calls[0].arguments[3].corte, 1001);
});

test('cadastro só chama o REST quando ligado', async (t) => {
  dublar(t);
  await Ciclo.rodar(servicos, 'b2c', { manual: true, env: { SHOPIFY_B2C_PEDIDOS_CORTE: '1001' } });
  assert.equal(Fluxo.cadastrarPendentes.mock.calls.length, 0);
  await Ciclo.rodar(servicos, 'b2c', { manual: true, env: { SHOPIFY_B2C_PEDIDOS_CORTE: '1001', SHOPIFY_B2C_CADASTRO_ATIVO: '1' } });
  assert.equal(Fluxo.cadastrarPendentes.mock.calls.length, 1);
});

test('dois ciclos da mesma loja ao mesmo tempo: o segundo é recusado', async (t) => {
  let soltar;
  const espera = new Promise((r) => { soltar = r; });
  dublar(t, { listar: async () => { await espera; return []; } });
  const opc = { manual: true, env: { SHOPIFY_B2C_PEDIDOS_CORTE: '1001' } };
  const a = Ciclo.rodar(servicos, 'b2c', opc);
  const b = await Ciclo.rodar(servicos, 'b2c', opc);
  soltar();
  const ra = await a;
  assert.equal(b.pulado, 'ciclo já em andamento');
  assert.equal(ra.pulado, undefined);
  const c = await Ciclo.rodar(servicos, 'b2c', opc);         // a trava é liberada no fim
  assert.equal(c.pulado, undefined);
});

test('erro num pedido não derruba o ciclo', async (t) => {
  dublar(t, { listar: async () => [{ number: 1050 }, { number: 1051 }] });
  t.mock.method(Fluxo, 'registrar', async (s, loja, p) => {
    if (p.number === 1050) throw new Error('falhou');
    return { jaExistia: false, orderNumber: p.number, status: 'recebido' };
  });
  const r = await Ciclo.rodar(servicos, 'b2c', { manual: true, env: { SHOPIFY_B2C_PEDIDOS_CORTE: '1001' } });
  assert.deepEqual(r.erros, ['1050: falhou']);
  assert.deepEqual(r.novos, [{ numero: 1051, status: 'recebido' }]);
});
