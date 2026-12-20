// Loja B2C: do pedido aprovado até o número do Protheus, pelo PedidoVenda/incluir. O montar()
// e o shopifyPedidoVenda são os de verdade, sobre bancos em memória; só a leitura da loja e o
// HTTP do Protheus são dublados. O que importa aqui é não duplicar nem perder pedido quando a
// resposta não chega. Rodar:  npm test

const test = require('node:test');
const assert = require('node:assert/strict');
const Fluxo = require('../services/shopifyPedidoFluxo');
const Pedidos = require('../services/shopifyPedidos');
const Rest = require('../services/protheusPedidoVenda');
const Api = require('../services/shopifyApi');
const { stagingComMemoria, filaComMemoria, pedidoDaLoja, CLIENTE } = require('./apoio/lojaFalsa');

Object.assign(process.env, { SHOPIFY_B2C_TIPO_GNATUS: 'DIG', SHOPIFY_B2C_VENDEDOR: '000091', SHOPIFY_B2C_TRANSPORTADORA: '000001' });

const DOC = '52998224725';
const real = { corte: 1001, simular: false };
const minutosAtras = (m) => new Date(Date.now() - m * 60000);
const semResposta = { http: 0, corpo: null, erro: 'TIMEOUT' };
const recusa = { http: 422, corpo: { status: 'REJEITADO', inconsistencias: [{ campo: 'C5_VEND1', mensagem: 'vendedor bloqueado' }] }, erro: null };

// cena(): a loja com um pedido de R$ 120 (frete 20), a fila com a linha dele e um Protheus que
// cria o pedido 098765 a cada chamada com simular = false. `responder` troca a resposta; com
// `cria`, o pedido nasce mesmo sem a resposta chegar. `aoLer` roda quando a loja é lida e
// `aoChamar`, durante a chamada ao Protheus.
function cena(t, { pedido = pedidoDaLoja({ frete: 20 }), linha = {}, cliente = CLIENTE, outras = [], responder, cria = !responder, aoLer, aoChamar } = {}) {
  const loja = { pedido };
  const tags = [];
  const corpos = [];
  t.mock.method(Pedidos, 'buscarPorNumero', async (l, n) => { if (aoLer) aoLer(Pg.linha('b2c', n)); return n === 1050 ? loja.pedido : pedidoDaLoja({ numero: n }); });
  t.mock.method(Api, 'loja', () => ({ gql: async (q, v) => { tags.push(...v.tags); return { tagsAdd: { userErrors: [] } }; }, checarUserErrors: () => {} }));
  const Protheus = stagingComMemoria({ cliente });
  const estado = { responder, cria };
  t.mock.method(Rest, 'incluirPedido', async (corpo) => {
    corpos.push(corpo);
    if (aoChamar) aoChamar(Pg.linha('b2c', 1050));
    const ja = Protheus.pedidosErp[corpo.id_externo];
    const total = corpo.pedido.itens.reduce((s, i) => s + i.preco * i.quantidade, 0);
    if (estado.cria && !corpo.simular && !ja) Protheus.pedidosErp[corpo.id_externo] = ['098765', corpo.cliente.cgc, estado.total ?? total];
    if (estado.responder) return estado.responder;
    return { http: 200, erro: null, corpo: { status: ja ? 'JA_EXISTIA' : 'CRIADO', simulado: corpo.simular, pedido: corpo.simular ? '' : '98765',
      cliente: { codigo: '015432', loja: '01', criado: !cliente }, total, inconsistencias: [] } };
  });
  const Pg = filaComMemoria([{ loja: 'b2c', order_number: 1050, shopify_id: 'gid://shopify/Order/1050', status: 'aprovado', cnpj: DOC, ...linha }, ...outras]);
  return { loja, Pg, Protheus, estado, corpos, tags, s: { Pg, Protheus }, linha: () => Pg.linha('b2c', 1050),
    enviar: (opc = {}) => Fluxo.enviarAprovados({ Pg, Protheus }, 'b2c', { ...real, ...opc }) };
}
const acoes = (c) => c.Pg.logs.map((l) => l.acao);

// ---------------------------------------------------------------- caminho normal
test('aprovado vira pedido no Protheus e fica confirmado na hora, com a tag na loja', async (t) => {
  const c = cena(t);
  const r = await c.enviar();
  assert.equal(r.enviados, 1);
  const l = c.linha();
  assert.deepEqual([l.status, l.pedido_erp, l.cliente_erp, l.envio_resultado, l.erro], ['confirmado', '098765', '015432', 'criado', null]);
  assert.ok(l.enviado_em && l.confirmado_em && l.tag_erp_em);
  assert.deepEqual(c.tags, ['erp-098765']);
  assert.equal(c.Protheus.tab.length, 0);                                    // nada na SZ6010
  assert.deepEqual([c.corpos.length, c.corpos[0].id_externo, c.corpos[0].simular, c.corpos[0].pedido.itens[0].tes], [1, 801050, false, '531']);
  assert.match(c.Pg.logs.find((x) => x.acao === 'enviado').detalhe, /id 801050 · doc 52998224725 · cliente 012345 · cond 001\/forma 2 · frete 20 · 008273 x1 @ 100 TES 531/);
});

test('cliente novo: o cadastro vai no pedido, e os dados pessoais saem da fila depois', async (t) => {
  const c = cena(t, { cliente: null, linha: { cadastro: { cliente: { cgc: DOC }, faltando: [] } } });
  await c.enviar();
  const { cliente } = c.corpos[0];
  assert.deepEqual([cliente.codigo, cliente.cgc, cliente.nome, cliente.genero, cliente.data_nascimento, cliente.cod_mun], ['', DOC, 'ANA TESTE', 'F', '1990-05-17', '05500']);
  assert.deepEqual([c.linha().status, c.linha().cliente_erp, c.linha().cadastro], ['confirmado', '015432', null]);
  assert.match(c.Pg.logs.find((x) => x.acao === 'confirmado').detalhe, /cliente 015432\/01 cadastrado/);
});

test('total do Protheus diferente do da loja: confirma, mas com o erro à vista', async (t) => {
  const c = cena(t, { cria: true, responder: { http: 200, erro: null, corpo: { status: 'CRIADO', simulado: false, pedido: '98765', total: 95 } } });
  await c.enviar();
  assert.equal(c.linha().status, 'confirmado');
  assert.equal(c.linha().erro, 'TOTAL: o pedido 098765 ficou com R$ 95.00 em itens no Protheus e o cliente pagou R$ 100.00: conferir');
});

// ---------------------------------------------------------------- sem resposta
test('sem resposta: não tenta de novo antes de 15 minutos, nem pelo botão', async (t) => {
  const c = cena(t, { responder: semResposta });
  const r = await c.enviar();
  assert.deepEqual([r.enviados, r.erros, c.linha().status, c.linha().envio_resultado], [0, 1, 'aprovado', 'incerto']);
  assert.equal(c.linha().erro, 'sem resposta do Protheus: o pedido pode ter sido criado. A intranet confere lá depois de 15 minutos, antes de mandar de novo');
  await c.enviar();
  await c.enviar({ manual: true });
  assert.equal(c.corpos.length, 1);
});

test('sem resposta, mas o pedido nasceu: adota o número, sem mandar de novo', async (t) => {
  const c = cena(t, { responder: semResposta, cria: true });
  await c.enviar();
  c.linha().envio_em = minutosAtras(16);
  const r = await c.enviar();
  assert.equal(r.enviados, 1);
  assert.deepEqual([c.linha().status, c.linha().pedido_erp, c.linha().erro], ['confirmado', '098765', null]);
  assert.equal(c.corpos.length, 1);
  assert.deepEqual(c.tags, ['erp-098765']);
});

// Sem isso, o pedido sairia da fila como "cancelado" com uma venda viva no Protheus.
test('pedido que nasceu e foi cancelado na loja antes da conferência também é adotado', async (t) => {
  const c = cena(t, { responder: semResposta, cria: true });
  await c.enviar();
  c.linha().envio_em = minutosAtras(16);
  c.loja.pedido = pedidoDaLoja({ frete: 20, cancelado: '2026-12-18T12:00:00Z' });
  await c.enviar();
  assert.deepEqual([c.linha().status, c.linha().pedido_erp], ['confirmado', '098765']);
});

test('sem resposta e o pedido não nasceu: manda de novo com o mesmo id', async (t) => {
  const c = cena(t, { responder: semResposta });
  await c.enviar();
  c.linha().envio_em = minutosAtras(16);
  Object.assign(c.estado, { responder: null, cria: true });
  await c.enviar();
  assert.deepEqual(c.corpos.map((x) => x.id_externo), [801050, 801050]);
  assert.equal(c.linha().status, 'confirmado');
});

test('a intranet caiu no meio do envio: a marca "enviando" segura o pedido até conferir', async (t) => {
  const c = cena(t, { linha: { envio_em: minutosAtras(5), envio_resultado: 'enviando' } });
  await c.enviar();
  assert.equal(c.corpos.length, 0);
  c.linha().envio_em = minutosAtras(16);
  await c.enviar();
  assert.equal(c.linha().status, 'confirmado');
});

test('Protheus sem resposta na conferência: espera, não manda de novo', async (t) => {
  const c = cena(t, { linha: { envio_em: minutosAtras(20), envio_resultado: 'incerto' } });
  const original = c.Protheus.connectAndQuery;
  c.Protheus.connectAndQuery = async (sql, p) => { if (/SC5010/.test(sql)) throw new Error('rede'); return original(sql, p); };
  const r = await c.enviar();
  assert.deepEqual([r.erros, c.corpos.length, c.linha().status], [1, 0, 'aprovado']);
  assert.match(c.linha().erro, /não deu para conferir no Protheus/);
});

test('dois ciclos ao mesmo tempo (reinício da API): só um manda', async (t) => {
  const c = cena(t);
  await Promise.all([c.enviar(), c.enviar()]);
  assert.equal(c.corpos.length, 1);
  assert.equal(c.linha().status, 'confirmado');
});

// O pedido adotado depois passa pela mesma conferência de valor do criado na hora.
test('pedido adotado com outro total no Protheus fica com o erro à vista', async (t) => {
  const c = cena(t, { responder: semResposta, cria: true });
  c.estado.total = 95;
  await c.enviar();
  c.linha().envio_em = minutosAtras(16);
  await c.enviar();
  assert.deepEqual([c.linha().status, c.linha().erro], ['confirmado',
    'TOTAL: o pedido 098765 ficou com R$ 95.00 em itens no Protheus e o cliente pagou R$ 100.00: conferir']);
});

test('o Postgres cai na hora de confirmar: a rodada seguinte adota e não perde a diferença de total', async (t) => {
  const c = cena(t, { cria: true, responder: { http: 200, erro: null, corpo: { status: 'CRIADO', simulado: false, pedido: '98765', total: 95 } } });
  c.estado.total = 95;
  const original = c.Pg.connectAndQuery;
  c.Pg.connectAndQuery = async (sql, p) => {
    if (p.st === 'confirmado' || /SET status = 'confirmado'/.test(sql)) throw new Error('banco fora');
    return original(sql, p);
  };
  await c.enviar();
  assert.equal(c.linha().status, 'aprovado');
  c.Pg.connectAndQuery = original;
  c.linha().envio_em = minutosAtras(16);
  await c.enviar();
  assert.equal(c.corpos.length, 1);
  assert.equal(c.linha().status, 'confirmado');
  assert.match(c.linha().erro, /^TOTAL: o pedido 098765/);
});

// A leitura da SC5 é suja (NOLOCK): o número pode ser de uma gravação que ainda vai ser desfeita.
test('pedido na SC5 ainda sem itens gravados não é adotado', async (t) => {
  const c = cena(t, { linha: { envio_em: minutosAtras(20), envio_resultado: 'incerto' } });
  c.Protheus.pedidosErp[801050] = ['098765', DOC, null];
  const r = await c.enviar();
  assert.deepEqual([r.erros, c.corpos.length, c.linha().status, c.linha().envio_resultado], [1, 0, 'aprovado', 'incerto']);
  assert.match(c.linha().erro, /pedido 098765 .*ainda sem itens/);
});

// Alguém volta a loja para simulação, ou a desliga, com um envio sem resposta em aberto.
test('sem resposta e a loja volta para simulação: o pedido que nasceu é adotado, mesmo cancelado na loja', async (t) => {
  for (const simulado_em of [null, new Date()]) {
    const c = cena(t, { responder: semResposta, cria: true, linha: { simulado_em } });
    await c.enviar();
    const erro = c.linha().erro;
    await c.enviar({ simular: true });                                       // dentro dos 15 minutos ninguém mexe
    assert.deepEqual([c.linha().status, c.linha().erro], ['aprovado', erro]);
    c.linha().envio_em = minutosAtras(16);
    c.loja.pedido = pedidoDaLoja({ frete: 20, cancelado: '2026-12-18T12:00:00Z' });
    await c.enviar({ simular: true });
    assert.deepEqual([c.linha().status, c.linha().pedido_erp, c.corpos.length], ['confirmado', '098765', 1]);
    t.mock.restoreAll();
  }
});

test('sem resposta, o pedido não nasceu e a loja voltou para simulação: confere uma vez e simula', async (t) => {
  const c = cena(t, { responder: semResposta });
  await c.enviar();
  c.linha().envio_em = minutosAtras(16);
  const r = await c.enviar({ simular: true });
  assert.deepEqual([r.simulados, c.linha().status, c.linha().envio_resultado, c.linha().erro], [1, 'aprovado', 'nao_criado', null]);
  assert.equal((await c.enviar({ simular: true })).simulados, 0);
});

test('durante a chamada a linha já diz que não há confirmação: se a API parar ali, o alerta pega', async (t) => {
  let durante;
  const c = cena(t, { aoChamar: (l) => { durante = { ...l }; } });
  await c.enviar();
  assert.equal(durante.envio_resultado, 'enviando');
  assert.match(durante.erro, /sem confirmação do Protheus/);
  assert.equal(c.linha().erro, null);
});

// Reinício da API: a instância antiga ainda roda quando a nova começa.
test('a rodada atrasada não desfaz o que a outra já confirmou nem tira da fila o que ela está mandando', async (t) => {
  const cancelado = pedidoDaLoja({ frete: 20, cancelado: '2026-12-18T12:00:00Z' });
  for (const feito of [{ status: 'confirmado', pedido_erp: '098765' }, { envio_resultado: 'enviando', envio_em: new Date() }]) {
    for (const simular of [false, true]) {
      const c = cena(t, { pedido: cancelado, aoLer: (l) => Object.assign(l, feito) });
      const r = await c.enviar({ simular });
      assert.deepEqual([c.linha().status, r.ignorados, c.Pg.logs.length], [feito.status || 'aprovado', 0, 0]);
      t.mock.restoreAll();
    }
  }
  const c = cena(t, { pedido: pedidoDaLoja({ frete: 21, itens: [] }), aoLer: (l) => Object.assign(l, { status: 'confirmado', erro: null }) });
  await c.enviar();
  assert.deepEqual([c.linha().status, c.linha().erro], ['confirmado', null]);
});

// ---------------------------------------------------------------- recusa e serviço fora
test('erro 500 do Protheus: a mensagem dele aparece no pedido e no log', async (t) => {
  const c = cena(t, { responder: { http: 500, erro: null, corpo: { status: 'ERRO', mensagem: 'falha ao gravar SC6' } } });
  await c.enviar();
  assert.equal(c.linha().envio_resultado, 'incerto');
  assert.equal(c.linha().erro, 'resposta inesperada do Protheus (HTTP 500: falha ao gravar SC6): o pedido pode ter sido criado. ' +
    'A intranet confere lá depois de 15 minutos, antes de mandar de novo');
  assert.ok(c.Pg.logs.some((l) => /HTTP 500: falha ao gravar SC6/.test(l.detalhe)));
});

test('recusado: fica aprovado com o motivo, e o ciclo só tenta de novo depois de 1 hora', async (t) => {
  const c = cena(t, { responder: recusa });
  const r = await c.enviar();
  assert.deepEqual([r.erros, c.linha().status, c.linha().envio_resultado], [1, 'aprovado', 'recusado']);
  assert.match(c.linha().erro, /C5_VEND1: vendedor bloqueado/);
  await c.enviar();
  assert.equal(c.corpos.length, 1);
  await c.enviar({ manual: true });                                          // quem corrigiu não espera
  assert.equal(c.corpos.length, 2);
  c.linha().envio_em = minutosAtras(61);
  await c.enviar();
  assert.equal(c.corpos.length, 3);
  assert.equal(acoes(c).filter((a) => a === 'erro').length, 1);              // a mesma recusa não repete no log
});

test('serviço fora do ar: para a rodada e tenta de novo no ciclo seguinte', async (t) => {
  const outra = { loja: 'b2c', order_number: 1051, shopify_id: 'x', status: 'aprovado', cnpj: DOC };
  for (const responder of [{ http: 503, corpo: null, erro: null }, { http: 404, corpo: null, erro: null }]) {
    const c = cena(t, { responder, outras: [outra] });
    const r = await c.enviar();
    assert.deepEqual([c.corpos.length, r.erros], [1, 1], String(responder.http));
    assert.equal(c.Pg.linha('b2c', 1051).erro, null);
    Object.assign(c.estado, { responder: null, cria: true });
    c.corpos.length = 0;
    await c.enviar();
    assert.ok(c.corpos.some((x) => x.id_externo === 801050), String(responder.http));
    t.mock.restoreAll();
  }
});

// ---------------------------------------------------------------- simulação
test('em simulação nada é chamado no Protheus: só o log do que seria enviado', async (t) => {
  const c = cena(t);
  const r = await c.enviar({ simular: true });
  assert.deepEqual([r.simulados, c.corpos.length, c.linha().status], [1, 0, 'aprovado']);
  assert.ok(c.linha().simulado_em);
  assert.match(c.Pg.logs.find((l) => l.acao === 'simulado').detalhe, /SIMULAÇÃO, nada gravado: id 801050/);
  assert.equal((await c.enviar({ simular: true })).simulados, 0);            // uma vez por pedido
});

test('simulação no Protheus, quando ligada: manda simular = true e guarda a resposta', async (t) => {
  const c = cena(t);
  await c.enviar({ simular: true, simularErp: true });
  assert.deepEqual([c.corpos.length, c.corpos[0].simular], [1, true]);
  assert.deepEqual([c.linha().status, c.linha().envio_resultado], ['aprovado', null]);
  assert.match(c.Pg.logs.find((l) => l.acao === 'simulado').detalhe, /o Protheus aceitou/);
});

// O Protheus responde 500 também quando a simulação deixou registro gravado: repetir a cada
// 10 minutos deixaria um por rodada.
test('simulação sem resposta ou com erro 500 não se repete sozinha', async (t) => {
  const erro500 = { http: 500, erro: null, corpo: { status: 'ERRO', mensagem: 'a simulação deixou registro gravado' } };
  for (const [responder, causa] of [[semResposta, 'sem resposta do Protheus'],
    [erro500, 'resposta inesperada do Protheus (HTTP 500: a simulação deixou registro gravado)']]) {
    const c = cena(t, { responder });
    const simular = (opc) => c.enviar({ simular: true, simularErp: true, ...opc });
    await simular();
    assert.equal(c.linha().erro, `simulação: ${causa}. Não se repete sozinha: conferir no Protheus se ficou algo gravado`);
    c.linha().envio_em = minutosAtras(600);
    await simular();
    assert.equal(c.corpos.length, 1);
    await simular({ manual: true });
    assert.equal(c.corpos.length, 2);
    Object.assign(c.estado, { responder: null, cria: true });
    await c.enviar();                                                        // no envio real ela não segura nada
    assert.equal(c.linha().status, 'confirmado');
    t.mock.restoreAll();
  }
});

test('simulação recusada pelo Protheus mostra o motivo e é repetida depois de 1 hora', async (t) => {
  const c = cena(t, { responder: recusa });
  const simular = (opc) => c.enviar({ simular: true, simularErp: true, ...opc });
  const r = await simular();
  assert.deepEqual([r.simulados, r.erros, c.linha().simulado_em], [0, 1, null]);
  assert.match(c.linha().erro, /^simulação: C5_VEND1: vendedor bloqueado/);
  await simular();
  assert.equal(c.corpos.length, 1);
  c.linha().envio_em = minutosAtras(61);
  await simular();
  assert.equal(c.corpos.length, 2);
});

// ---------------------------------------------------------------- mudou depois de aprovado
test('reembolsado antes do envio: bloqueado, nada vai ao Protheus', async (t) => {
  const c = cena(t, { pedido: pedidoDaLoja({ frete: 20, situacao: 'REFUNDED' }) });
  const r = await c.enviar();
  assert.deepEqual([r.devolvidos, c.corpos.length, c.linha().status], [1, 0, 'bloqueado']);
});

test('cliente novo aprovado que ficou sem um dado volta para aguardando_cadastro', async (t) => {
  const pedido = pedidoDaLoja({ frete: 20 });
  delete pedido.customer.genero;
  const c = cena(t, { pedido, cliente: null });
  await c.enviar();
  assert.deepEqual([c.corpos.length, c.linha().status, c.linha().motivo], [0, 'aguardando_cadastro', 'cliente novo, falta para o cadastro: gênero']);
});
