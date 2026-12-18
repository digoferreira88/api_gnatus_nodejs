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

const diasAtras = (n) => new Date(Date.now() - n * 86400000);
const servicosCom = (ultimo) => ({ Pg: { connectAndQuery: async () => [{ ultimo }] }, Protheus: {} });
const servicos = servicosCom(diasAtras(1));
const lista = (pedidos, truncado = false) => async () => ({ pedidos, truncado });

function dublar(t, { listar = lista([]), configurado = true } = {}) {
  t.mock.method(Api, 'loja', () => ({ configurado: () => configurado }));
  t.mock.method(Pedidos, 'listarDesde', listar);
  t.mock.method(Fluxo, 'registrar', async (s, loja, p) => ({ jaExistia: false, orderNumber: p.number, status: 'aprovado' }));
  t.mock.method(Fluxo, 'reavaliarPendentes', async () => ({ reavaliados: 0, mudaram: 0 }));
  t.mock.method(Fluxo, 'enviarAprovados', async () => ({ enviados: 0, simulados: 0 }));
  t.mock.method(Fluxo, 'conciliar', async () => ({ confirmados: 0 }));
  t.mock.method(Alertas, 'enviarPendentes', async () => ({ enviados: 0 }));
  t.mock.method(Alertas, 'avisarFalha', async () => true);
}

test('padrão: desligado, simulando, sem corte', () =>
  assert.deepEqual(Ciclo.config('b2c', {}), { ativo: false, simular: true, corte: null, simularErp: false }));

test('chaves da B2C', () =>
  assert.deepEqual(Ciclo.config('b2c', { SHOPIFY_B2C_PEDIDOS_ATIVO: '1', SHOPIFY_B2C_PEDIDOS_SIMULAR: '0', SHOPIFY_B2C_PEDIDOS_CORTE: '1003', SHOPIFY_B2C_PEDIDOS_SIMULAR_ERP: '1' }),
    { ativo: true, simular: false, corte: 1003, simularErp: true }));

test('a B2B não lê as chaves da B2C', () => {
  assert.equal(Ciclo.config('b2b', { SHOPIFY_B2C_PEDIDOS_ATIVO: '1' }).ativo, false);
  assert.equal(Ciclo.config('b2b', { SHOPIFY_B2C_PEDIDOS_SIMULAR_ERP: '1', SHOPIFY_PEDIDOS_SIMULAR_ERP: '1' }).simularErp, false);  // a SZ6010 não simula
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
  dublar(t, { listar: lista([{ number: 1050 }]) });
  const r = await Ciclo.rodar(servicos, 'b2c', { manual: true, env: { SHOPIFY_B2C_PEDIDOS_CORTE: '1001', SHOPIFY_B2C_PEDIDOS_SIMULAR: '0' } });
  assert.equal(r.simular, true);
  assert.equal(Fluxo.enviarAprovados.mock.calls[0].arguments[2].simular, true);
  assert.deepEqual(r.novos, [{ numero: 1050, status: 'aprovado' }]);
  assert.equal(Fluxo.registrar.mock.calls[0].arguments[3].corte, 1001);
});

test('o envio sabe se a rodada é manual e se simula no Protheus', async (t) => {
  dublar(t);
  const base = { SHOPIFY_B2C_PEDIDOS_ATIVO: '1', SHOPIFY_B2C_PEDIDOS_CORTE: '1001' };
  await Ciclo.rodar(servicos, 'b2c', { env: base });
  await Ciclo.rodar(servicos, 'b2c', { manual: true, origem: 'MANUAL', env: { ...base, SHOPIFY_B2C_PEDIDOS_SIMULAR_ERP: '1' } });
  assert.deepEqual(Fluxo.enviarAprovados.mock.calls.map((c) => [c.arguments[2].manual, c.arguments[2].simularErp, c.arguments[2].origem]),
    [[false, false, 'CRON'], [true, true, 'MANUAL']]);
});

test('dois ciclos da mesma loja ao mesmo tempo: o segundo é recusado', async (t) => {
  let soltar;
  const espera = new Promise((r) => { soltar = r; });
  dublar(t, { listar: async () => { await espera; return { pedidos: [], truncado: false }; } });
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
  dublar(t, { listar: lista([{ number: 1050 }, { number: 1051 }]) });
  t.mock.method(Fluxo, 'registrar', async (s, loja, p) => {
    if (p.number === 1050) throw new Error('falhou');
    return { jaExistia: false, orderNumber: p.number, status: 'recebido' };
  });
  const r = await Ciclo.rodar(servicos, 'b2c', { manual: true, env: { SHOPIFY_B2C_PEDIDOS_CORTE: '1001' } });
  assert.deepEqual(r.erros, ['1050: falhou']);
  assert.deepEqual(r.novos, [{ numero: 1051, status: 'recebido' }]);
});

// ---------------------------------------------------------------- etapas isoladas
const ligada = { SHOPIFY_B2C_PEDIDOS_ATIVO: '1', SHOPIFY_B2C_PEDIDOS_CORTE: '1001', SHOPIFY_PEDIDOS_ALERTA_EMAILS: 'a@exemplo.com' };
const chamadas = (o, f) => o[f].mock.calls.length;

test('uma etapa que falha não impede as outras, e os alertas sempre saem', async (t) => {
  dublar(t);
  t.mock.method(Fluxo, 'reavaliarPendentes', async () => { throw new Error('banco'); });
  t.mock.method(Fluxo, 'enviarAprovados', async () => { throw new Error('Protheus fora'); });
  const r = await Ciclo.rodar(servicos, 'b2c', { manual: true, env: ligada });
  assert.deepEqual(r.erros, ['reavaliar: banco', 'enviar: Protheus fora']);
  assert.deepEqual([chamadas(Fluxo, 'conciliar'), chamadas(Alertas, 'enviarPendentes')], [1, 1]);
  assert.equal(r.envio, null);
});

// Com a loja fora do ar, reavaliar e enviar dariam o mesmo erro em cada pedido.
test('loja fora do ar: não tenta pedido por pedido, mas confere o Protheus e alerta', async (t) => {
  dublar(t, { listar: async () => { throw new Error('Shopify: HTTP 503'); } });
  const r = await Ciclo.rodar(servicos, 'b2c', { manual: true, env: ligada });
  assert.deepEqual(r.erros, ['ler a loja: Shopify: HTTP 503']);
  assert.deepEqual([chamadas(Fluxo, 'reavaliarPendentes'), chamadas(Fluxo, 'enviarAprovados')], [0, 0]);
  assert.deepEqual([chamadas(Fluxo, 'conciliar'), chamadas(Alertas, 'enviarPendentes')], [1, 1]);
});

test('erro em pedido na reavaliação e na conciliação aparece no resultado', async (t) => {
  dublar(t);
  t.mock.method(Fluxo, 'reavaliarPendentes', async () => ({ reavaliados: 2, mudaram: 0, erros: 2 }));
  t.mock.method(Fluxo, 'conciliar', async () => ({ confirmados: 0, erros: 1, detalhes: ['1049: rede'] }));
  const r = await Ciclo.rodar(servicos, 'b2c', { manual: true, env: ligada });
  assert.deepEqual(r.erros, ['reavaliar: erro em 2 pedido(s), ver o histórico de cada um', 'conferir no Protheus: 1049: rede']);
});

// ---------------------------------------------------------------- janela de leitura
test('a janela de leitura cresce com o tempo parado, entre 7 e 60 dias', async (t) => {
  for (const [ultimo, dias] of [[diasAtras(1), 7], [diasAtras(20), 21], [diasAtras(100), 60], [null, 60]]) {
    dublar(t);
    await Ciclo.rodar(servicosCom(ultimo), 'b2c', { manual: true, env: ligada });
    assert.equal(Pedidos.listarDesde.mock.calls[0].arguments[1].dias, dias);
    t.mock.restoreAll();
  }
});

test('lista cortada pelo teto é erro visível', async (t) => {
  dublar(t, { listar: lista([{ number: 1050 }], true) });
  const r = await Ciclo.rodar(servicos, 'b2c', { manual: true, env: ligada });
  assert.deepEqual(r.erros, ['ler a loja: lista cortada em 1 pedidos: há mais pedidos do que o ciclo lê']);
  assert.equal(r.novos.length, 1);
});

// ---------------------------------------------------------------- aviso de ciclo quebrado
test('três rodadas seguidas com erro avisam uma vez; voltou ao normal, rearma', async (t) => {
  dublar(t);
  let quebrado = false;
  t.mock.method(Fluxo, 'conciliar', async () => { if (quebrado) throw new Error('VPN caiu'); return { confirmados: 0 }; });
  const rodada = () => Ciclo.rodar(servicos, 'b2c', { env: ligada });
  await rodada();
  quebrado = true;
  await rodada(); await rodada();
  assert.equal(chamadas(Alertas, 'avisarFalha'), 0);
  await rodada(); await rodada(); await rodada();
  assert.equal(chamadas(Alertas, 'avisarFalha'), 1);
  assert.deepEqual(Alertas.avisarFalha.mock.calls[0].arguments,
    [{ loja: 'b2c', rodadas: 3, erros: ['conferir no Protheus: VPN caiu'] }, { emails: 'a@exemplo.com' }]);
  quebrado = false; await rodada();
  quebrado = true; await rodada(); await rodada(); await rodada();
  assert.equal(chamadas(Alertas, 'avisarFalha'), 2);
  quebrado = false; await rodada();
});

test('rodada manual não conta para o aviso: quem clicou já vê o erro', async (t) => {
  dublar(t, { listar: async () => { throw new Error('x'); } });
  for (let i = 0; i < 4; i++) await Ciclo.rodar(servicos, 'b2c', { manual: true, origem: 'MANUAL', env: ligada });
  assert.equal(chamadas(Alertas, 'avisarFalha'), 0);
});

test('e-mail do aviso que não saiu é tentado na rodada seguinte', async (t) => {
  dublar(t, { listar: async () => { throw new Error('x'); } });
  let tentativas = 0;
  t.mock.method(Alertas, 'avisarFalha', async () => { if (++tentativas === 1) throw new Error('SMTP'); return true; });
  for (let i = 0; i < 5; i++) await Ciclo.rodar(servicos, 'b2c', { env: ligada });
  assert.equal(tentativas, 2);
});
