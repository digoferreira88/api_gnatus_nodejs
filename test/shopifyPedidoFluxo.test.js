// Fluxo do pedido por loja (services/shopifyPedidoFluxo.js): registrar, reavaliar,
// cadastrar, decidir, enviar e conciliar. Pg e Protheus falsos; a leitura da loja, o
// montar() e o REST de cliente são dublados. Nada conecta. Rodar:  npm test

const test = require('node:test');
const assert = require('node:assert/strict');
const Fluxo = require('../services/shopifyPedidoFluxo');
const Pedidos = require('../services/shopifyPedidos');
const ClienteRest = require('../services/protheusClienteRest');
const Api = require('../services/shopifyApi');

function falso(responder = () => []) {
  const chamadas = [];
  return { chamadas, connectAndQuery: async (sql, params = {}) => { chamadas.push({ sql, params }); return (await responder(sql, params)) || []; } };
}

const pedidoLoja = { id: 'gid://shopify/Order/9001', number: 1050, cancelledAt: null, lineItems: { nodes: [] } };
const mOk = (over = {}) => ({
  loja: 'b2c', numero: 1050, shopifyId: 'gid://shopify/Order/9001', total: 100, frete: 0, gateway: 'manual',
  clienteFaltando: false, cadastro: null,
  payload: { loja: 'b2c', orderNumber: 1050, cnpj: '52998224725', clienteErp: '012345', condPag: '000', formaPag: '2',
    tabelaPreco: '', transportadora: 'FOB', frete: 0, itens: [{ produto: '008273', quantidade: 1, preco: 100 }] },
  avisos: [], impedimentos: [], destino: { status: 'aprovado', motivo: 'pagamento confirmado' }, pronto: true, ...over
});

function dublar(t, { montar = mOk(), pedido = pedidoLoja, rest } = {}) {
  t.mock.method(Pedidos, 'buscarPorNumero', async () => pedido);
  t.mock.method(Pedidos, 'montar', async () => montar);
  t.mock.method(Api, 'loja', () => ({ gql: async () => ({ tagsAdd: { userErrors: [] } }), checarUserErrors: () => {} }));
  if (rest) t.mock.method(ClienteRest, 'incluirCliente', async () => rest);
}

const insertsNaStaging = (Protheus) => Protheus.chamadas.filter((c) => /INSERT INTO MURO/.test(c.sql)).length;

test('toda query que filtra por order_number filtra também por loja', async (t) => {
  dublar(t, { montar: mOk({ destino: { status: 'aguardando_credito', motivo: 'x' } }) });
  const Pg = falso((sql) => {
    if (/SELECT status, pedido_erp, cancelado_loja_em/.test(sql)) return [];
    if (/status IN \('recebido'/.test(sql)) return [{ order_number: 1050, status: 'bloqueado', motivo: 'y' }];
    if (/SELECT status, cnpj/.test(sql)) return [{ status: 'aguardando_credito', cnpj: '52998224725', itens: 1, valor: '100.00', frete: '0', cond_pag: '000', forma_pag: '2' }];
    if (/RETURNING order_number/.test(sql)) return [{ order_number: 1050 }];
    if (/status = 'aprovado'/.test(sql)) return [{ order_number: 1050 }];
    if (/status = 'enviado'/.test(sql)) return [{ order_number: 1050, shopify_id: 'gid://shopify/Order/9001', enviado_em: new Date(Date.now() - 600000) }];
    return [];
  });
  const Protheus = falso((sql) => (/COUNT\(\*\) linhas/.test(sql) ? [{ linhas: 1, com_numero: 1, pedido: '098765' }] : []));
  const s = { Pg, Protheus };
  await Fluxo.registrar(s, 'b2c', pedidoLoja, { corte: 1001 });
  await Fluxo.reavaliarPendentes(s, 'b2c', { corte: 1001 });
  await Fluxo.decidir(s, 'b2c', 1050, { aprovado: true, usuario: 'teste', corte: 1001 });
  await Fluxo.enviarAprovados(s, 'b2c', { simular: true, corte: 1001 });
  await Fluxo.conciliar(s, 'b2c', {});
  const suspeitas = Pg.chamadas.filter((c) => /order_number\s*=\s*@n/.test(c.sql) && !/loja\s*=\s*@loja/.test(c.sql));
  assert.deepEqual(suspeitas.map((c) => c.sql), []);
  const comLoja = Pg.chamadas.filter((c) => 'loja' in c.params);
  assert.ok(comLoja.length > 5);
  assert.ok(comLoja.every((c) => c.params.loja === 'b2c'));
  assert.ok(Protheus.chamadas.filter((c) => /lerRetorno|Z6_IDPORTAL/.test(c.sql)).every((c) => c.params.id === 701050));
});

test('pedido novo da B2C entra com loja, destino e dados de cadastro', async (t) => {
  const cad = { cliente: { cgc: '52998224725' }, faltando: ['bairro'] };
  dublar(t, { montar: mOk({ clienteFaltando: true, cadastro: cad, destino: { status: 'aguardando_cadastro', motivo: 'cliente não cadastrado no Protheus' }, pronto: false }) });
  const Pg = falso();
  const r = await Fluxo.registrar({ Pg, Protheus: falso() }, 'b2c', pedidoLoja, { corte: 1001 });
  const ins = Pg.chamadas.find((c) => /INSERT INTO tab_shopify_pedido\b/.test(c.sql));
  assert.deepEqual([ins.params.loja, ins.params.n, ins.params.st, ins.params.mot], ['b2c', 1050, 'aguardando_cadastro', 'cliente não cadastrado no Protheus']);
  assert.deepEqual(JSON.parse(ins.params.cad), cad);
  assert.match(ins.sql, /ON CONFLICT \(loja, order_number\) DO NOTHING/);
  assert.deepEqual([r.jaExistia, r.status], [false, 'aguardando_cadastro']);
});

test('pedido leve da listagem é lido por completo antes de montar', async (t) => {
  dublar(t);
  const Pg = falso();
  await Fluxo.registrar({ Pg, Protheus: falso() }, 'b2c', { id: 'gid://shopify/Order/9001', number: 1050, cancelledAt: null }, { corte: 1001 });
  assert.equal(Pedidos.buscarPorNumero.mock.calls.length, 1);
  assert.deepEqual(Pedidos.buscarPorNumero.mock.calls[0].arguments, ['b2c', 1050]);
});

test('cancelado na loja depois de enviado marca para alerta, sem reler o pedido', async (t) => {
  dublar(t);
  const Pg = falso((sql) => (/SELECT status, pedido_erp, cancelado_loja_em/.test(sql) ? [{ status: 'enviado', pedido_erp: null, cancelado_loja_em: null }] : []));
  const r = await Fluxo.registrar({ Pg, Protheus: falso() }, 'b2c', { number: 1050, cancelledAt: '2026-12-18T10:00:00Z' }, { corte: 1001 });
  assert.equal(r.jaExistia, true);
  assert.ok(Pg.chamadas.some((c) => /cancelado_loja_em\s*=\s*NOW\(\)/.test(c.sql)));
  assert.equal(Pedidos.buscarPorNumero.mock.calls.length, 0);
});

test('reembolsado na loja depois de ir ao ERP também marca para alerta, uma vez', async (t) => {
  dublar(t);
  const linha = (over) => falso((sql) => (/SELECT status, pedido_erp, cancelado_loja_em/.test(sql) ? [{ status: 'confirmado', pedido_erp: '098765', cancelado_loja_em: null, ...over }] : []));
  const marcou = (Pg) => Pg.chamadas.some((c) => /cancelado_loja_em\s*=\s*NOW\(\)/.test(c.sql));
  for (const displayFinancialStatus of ['REFUNDED', 'PARTIALLY_REFUNDED', 'VOIDED']) {
    const Pg = linha();
    await Fluxo.registrar({ Pg, Protheus: falso() }, 'b2c', { number: 1050, cancelledAt: null, displayFinancialStatus }, { corte: 1001 });
    assert.ok(marcou(Pg), displayFinancialStatus);
    assert.match(Pg.chamadas.find((c) => /INTO tab_shopify_pedido_log/.test(c.sql)).params.d, new RegExp(`\\(${displayFinancialStatus}\\) depois de ir ao ERP \\(pedido 098765\\)`));
  }
  const pago = linha();
  await Fluxo.registrar({ Pg: pago, Protheus: falso() }, 'b2c', { number: 1050, cancelledAt: null, displayFinancialStatus: 'PAID' }, { corte: 1001 });
  assert.ok(!marcou(pago));
  const jaAvisado = linha({ cancelado_loja_em: new Date() });
  await Fluxo.registrar({ Pg: jaAvisado, Protheus: falso() }, 'b2c', { number: 1050, cancelledAt: null, displayFinancialStatus: 'REFUNDED' }, { corte: 1001 });
  assert.ok(!marcou(jaAvisado));
});

test('reavaliar muda o status quando o destino muda', async (t) => {
  dublar(t, { montar: mOk() });
  const Pg = falso((sql) => (/status IN \('recebido'/.test(sql) ? [{ order_number: 1050, status: 'aguardando_cadastro', motivo: 'cliente não cadastrado no Protheus' }] : []));
  const r = await Fluxo.reavaliarPendentes({ Pg, Protheus: falso() }, 'b2c', { corte: 1001 });
  assert.deepEqual([r.reavaliados, r.mudaram], [1, 1]);
  const up = Pg.chamadas.find((c) => /SET status_desde/.test(c.sql));
  assert.equal(up.params.st, 'aprovado');
  assert.match(up.sql, /alertas - 'parado'/);
});

test('em simulação nada vai para a SZ6010', async (t) => {
  dublar(t);
  const Pg = falso((sql) => (/status = 'aprovado'/.test(sql) ? [{ order_number: 1050 }] : []));
  const Protheus = falso();
  const r = await Fluxo.enviarAprovados({ Pg, Protheus }, 'b2c', { simular: true, corte: 1001 });
  assert.equal(r.simulados, 1);
  assert.equal(insertsNaStaging(Protheus), 0);
  assert.ok(Pg.chamadas.some((c) => /simulado_em\s*=\s*NOW\(\)/.test(c.sql)));
  assert.ok(Pg.chamadas.some((c) => /simulado_em IS NULL/.test(c.sql)));
});

test('envio real grava na SZ6010 e marca enviado', async (t) => {
  dublar(t);
  const Pg = falso((sql) => (/status = 'aprovado'/.test(sql) ? [{ order_number: 1050 }] : []));
  const Protheus = falso((sql) => (/COUNT\(\*\) n/.test(sql) ? [{ n: insertsNaStaging(Protheus), pedido: '' }] : []));
  const r = await Fluxo.enviarAprovados({ Pg, Protheus }, 'b2c', { simular: false, corte: 1001 });
  assert.equal(r.enviados, 1);
  assert.equal(insertsNaStaging(Protheus), 1);
  assert.ok(Pg.chamadas.some((c) => /SET status_desde/.test(c.sql) && c.params.st === 'enviado'));
});

test('cancelado entre a aprovação e o envio vira ignorado, sem envio', async (t) => {
  dublar(t, { montar: mOk({ destino: { status: 'ignorado', motivo: 'cancelado na loja' }, pronto: false }) });
  const Pg = falso((sql) => (/status = 'aprovado'/.test(sql) ? [{ order_number: 1050 }] : []));
  const Protheus = falso();
  const r = await Fluxo.enviarAprovados({ Pg, Protheus }, 'b2c', { simular: false, corte: 1001 });
  assert.equal(r.ignorados, 1);
  assert.equal(insertsNaStaging(Protheus), 0);
  assert.ok(Pg.chamadas.some((c) => /SET status_desde/.test(c.sql) && c.params.st === 'ignorado'));
});

const comCadastro = (sql) => (/status = 'aguardando_cadastro'/.test(sql) ? [{ order_number: 1050, cadastro: { cliente: { cgc: '52998224725' } } }] : []);

test('REST OK não tira o pedido de aguardando_cadastro', async (t) => {
  dublar(t, { rest: { http: 200, corpo: { status: 'CRIADO', cliente: { codigo: '012345', loja: '01' } } } });
  const Pg = falso(comCadastro);
  const r = await Fluxo.cadastrarPendentes({ Pg }, 'b2c', { simular: false });
  assert.equal(r.ok, 1);
  assert.equal(Pg.chamadas.filter((c) => /SET status/.test(c.sql)).length, 0);
  assert.equal(JSON.parse(JSON.stringify(ClienteRest.incluirCliente.mock.calls[0].arguments[0])).origem, 'SHOPIFY_B2C');
});

test('REST recusado soma tentativa e guarda o erro', async (t) => {
  dublar(t, { rest: { http: 422, corpo: { status: 'REJEITADO', inconsistencias: [{ campo: 'A1_PFISICA', mensagem: 'RG obrigatório' }] } } });
  const Pg = falso(comCadastro);
  const r = await Fluxo.cadastrarPendentes({ Pg }, 'b2c', { simular: false });
  assert.equal(r.rejeitados, 1);
  const up = Pg.chamadas.find((c) => /cadastro_tentativas\s*=\s*cadastro_tentativas \+ 1/.test(c.sql));
  assert.match(up.params.erro, /RG obrigatório/);
});

const tentativaContada = (Pg) => Pg.chamadas.some((c) => /cadastro_tentativas\s*=\s*cadastro_tentativas \+ 1/.test(c.sql));

// Três tentativas são para dado errado do cliente. Protheus fora do ar por meia hora não
// pode gastar as três e deixar o cliente sem cadastro.
test('Protheus fora do ar não gasta tentativa e para a rodada', async (t) => {
  dublar(t, { rest: { http: 0, erro: 'timeout' } });
  const Pg = falso((sql) => (/status = 'aguardando_cadastro'/.test(sql)
    ? [1050, 1051, 1052].map((n) => ({ order_number: n, cadastro: { cliente: { cgc: '52998224725' } } })) : []));
  const r = await Fluxo.cadastrarPendentes({ Pg }, 'b2c', { simular: false });
  assert.deepEqual([r.tentados, r.indisponivel], [1, 1]);
  assert.equal(tentativaContada(Pg), false);
});

test('cadastro simulado não gasta tentativa e não se repete a cada ciclo', async (t) => {
  dublar(t, { rest: { http: 200, corpo: { status: 'CRIADO' } } });
  const Pg = falso(comCadastro);
  await Fluxo.cadastrarPendentes({ Pg }, 'b2c', { simular: true });
  assert.equal(tentativaContada(Pg), false);
  assert.ok(Pg.chamadas.some((c) => /cadastro_simulado_em\s*=\s*NOW\(\)/.test(c.sql)));
  const fila = (cs) => cs.find((c) => /SELECT[\s\S]*status = 'aguardando_cadastro'/.test(c.sql)).sql;
  assert.match(fila(Pg.chamadas), /cadastro_simulado_em IS NULL/);
  const real = falso(comCadastro);
  t.mock.method(ClienteRest, 'incluirCliente', async () => ({ http: 200, corpo: { status: 'CRIADO', cliente: { codigo: '012345', loja: '01' } } }));
  await Fluxo.cadastrarPendentes({ Pg: real }, 'b2c', { simular: false });             // ligou de verdade: todos entram
  assert.doesNotMatch(fila(real.chamadas), /cadastro_simulado_em IS NULL/);
  assert.equal(tentativaContada(real), true);
  const botao = falso(comCadastro);
  await Fluxo.cadastrarPendentes({ Pg: botao }, 'b2c', { simular: true, numero: 1050 }); // o botão da tela sempre tenta
  assert.doesNotMatch(fila(botao.chamadas), /cadastro_simulado_em IS NULL/);
});

test('cadastro só roda na B2C', async (t) => {
  dublar(t, { rest: { http: 200, corpo: {} } });
  const Pg = falso(comCadastro);
  const r = await Fluxo.cadastrarPendentes({ Pg }, 'b2b', { simular: false });
  assert.equal(r.tentados, 0);
  assert.equal(Pg.chamadas.length, 0);
});

test('confirmação grava a tag erp-<número> na loja', async (t) => {
  dublar(t);
  const Pg = falso((sql) => (/status = 'enviado'/.test(sql) ? [{ order_number: 1050, shopify_id: 'gid://shopify/Order/9001', enviado_em: new Date() }] : []));
  const Protheus = falso((sql) => (/COUNT\(\*\) linhas/.test(sql) ? [{ linhas: 1, com_numero: 1, pedido: '098765' }] : []));
  const gqls = [];
  t.mock.method(Api, 'loja', () => ({ gql: async (q, v) => { gqls.push(v); return { tagsAdd: { userErrors: [] } }; }, checarUserErrors: () => {} }));
  const r = await Fluxo.conciliar({ Pg, Protheus }, 'b2c', {});
  assert.equal(r.confirmados, 1);
  assert.deepEqual(gqls[0], { id: 'gid://shopify/Order/9001', tags: ['erp-098765'] });
  assert.ok(Pg.chamadas.some((c) => /tag_erp_em\s*=\s*NOW\(\)/.test(c.sql)));
});


// O Shopify só mostra ao app os últimos 60 dias de pedidos (escopo read_orders). "Não
// achei" não quer dizer "não existe": visto no #1089 da B2B, real e já no Protheus.
const naoAchado = (linha) => (sql) => (/status IN \('recebido'/.test(sql) ? [{ order_number: 1050, motivo: 'm', dias: 5, ...linha }] : []);

test('pedido parado que a loja não mostra mais continua na fila, com o motivo', async (t) => {
  for (const status of ['bloqueado', 'aguardando_cadastro']) {
    dublar(t, { pedido: null });
    const Pg = falso(naoAchado({ status, dias: 75 }));
    const r = await Fluxo.reavaliarPendentes({ Pg, Protheus: falso() }, 'b2c', { corte: 1001 });
    const up = Pg.chamadas.find((c) => /SET status_desde/.test(c.sql));
    assert.equal(up.params.st, status);
    assert.match(up.params.mot, /não encontrado na loja/);
    assert.equal(r.mudaram, 0);
    t.mock.restoreAll();
  }
});

test('nunca pago e fora da janela de 60 dias sai da fila dizendo por quê', async (t) => {
  dublar(t, { pedido: null });
  const velho = falso(naoAchado({ status: 'recebido', dias: 61 }));
  await Fluxo.reavaliarPendentes({ Pg: velho, Protheus: falso() }, 'b2c', { corte: 1001 });
  const up = velho.chamadas.find((c) => /SET status_desde/.test(c.sql));
  assert.equal(up.params.st, 'ignorado');
  assert.match(up.params.mot, /sem pagamento há mais de 60 dias/);
  const novo = falso(naoAchado({ status: 'recebido', dias: 5 }));
  await Fluxo.reavaliarPendentes({ Pg: novo, Protheus: falso() }, 'b2c', { corte: 1001 });
  assert.equal(novo.chamadas.find((c) => /SET status_desde/.test(c.sql)).params.st, 'recebido');
});

test('o mesmo "não encontrado" não repete no log a cada ciclo', async (t) => {
  dublar(t, { pedido: null });
  const Pg = falso(naoAchado({ status: 'bloqueado' }));
  await Fluxo.reavaliarPendentes({ Pg, Protheus: falso() }, 'b2c', { corte: 1001 });
  const mot = Pg.chamadas.find((c) => /SET status_desde/.test(c.sql)).params.mot;
  const Pg2 = falso(naoAchado({ status: 'bloqueado', motivo: mot }));
  await Fluxo.reavaliarPendentes({ Pg: Pg2, Protheus: falso() }, 'b2c', { corte: 1001 });
  assert.equal(Pg.chamadas.filter((c) => /INTO tab_shopify_pedido_log/.test(c.sql)).length, 1);
  assert.equal(Pg2.chamadas.filter((c) => /INTO tab_shopify_pedido_log/.test(c.sql)).length, 0);
});

test('aprovado que a loja não mostra não é enviado nem descartado', async (t) => {
  dublar(t, { pedido: null });
  const Pg = falso((sql) => (/status = 'aprovado'/.test(sql) ? [{ order_number: 1050, erro: null }] : []));
  const Protheus = falso();
  const r = await Fluxo.enviarAprovados({ Pg, Protheus }, 'b2c', { simular: false, corte: 1001 });
  assert.deepEqual([r.erros, r.ignorados, r.enviados, insertsNaStaging(Protheus)], [1, 0, 0, 0]);
  assert.ok(!Pg.chamadas.some((c) => /SET status_desde/.test(c.sql)));
  assert.match(Pg.chamadas.find((c) => /SET erro = @e/.test(c.sql)).params.e, /não encontrado na loja/);
});

test('erro de envio repetido não enche o log', async (t) => {
  dublar(t, { montar: mOk({ pronto: false, impedimentos: ['produto X bloqueado'] }) });
  const Pg = falso((sql) => (/status = 'aprovado'/.test(sql) ? [{ order_number: 1050, erro: 'produto X bloqueado' }] : []));
  await Fluxo.enviarAprovados({ Pg, Protheus: falso() }, 'b2c', { simular: false, corte: 1001 });
  assert.equal(Pg.chamadas.filter((c) => /INTO tab_shopify_pedido_log/.test(c.sql)).length, 0);
});

test('as filas andam em rodízio: pedido velho parado não segura os novos', async (t) => {
  dublar(t);
  t.mock.method(Pedidos, 'buscarPorNumero', async () => { throw new Error('rede'); });
  const Pg = falso(naoAchado({ status: 'recebido' }));
  await Fluxo.reavaliarPendentes({ Pg, Protheus: falso() }, 'b2c', { corte: 1001 });
  await Fluxo.enviarAprovados({ Pg, Protheus: falso() }, 'b2c', { simular: false, corte: 1001 });
  assert.match(Pg.chamadas.find((c) => /status IN \('recebido'/.test(c.sql)).sql, /ORDER BY atualizado_em/);
  assert.match(Pg.chamadas.find((c) => /status = 'aprovado'/.test(c.sql)).sql, /ORDER BY atualizado_em/);
  // Quem deu erro também vai para o fim da fila.
  assert.ok(Pg.chamadas.some((c) => /UPDATE tab_shopify_pedido\s+SET atualizado_em = NOW\(\)/.test(c.sql) && c.params.n === 1050));
});

test('a tag erp- só é gravada na B2C (o app da B2B não tem write_orders)', async (t) => {
  dublar(t);
  const Pg = falso((sql) => (/status = 'enviado'/.test(sql) ? [{ order_number: 1050, shopify_id: 'gid://shopify/Order/9001', enviado_em: new Date() }] : []));
  const Protheus = falso((sql) => (/COUNT\(\*\) linhas/.test(sql) ? [{ linhas: 1, com_numero: 1, pedido: '098765' }] : []));
  const r = await Fluxo.conciliar({ Pg, Protheus }, 'b2b', {});
  assert.deepEqual([r.confirmados, r.tags], [1, 0]);
  assert.equal(Api.loja.mock.calls.length, 0);
  assert.ok(!Pg.chamadas.some((c) => /tag_erp_em IS NULL/.test(c.sql)));
});
