// Loja B2B: do pedido aprovado até o número do Protheus, com o montar() e a staging de verdade
// (services/shopifyPedidos.js e protheusPedidoStaging.js) sobre bancos em memória: só a
// leitura da loja é dublada. Cobre o que pode dar errado entre a aprovação e o envio. O envio
// da B2C está em shopifyPedidoEnvioB2c.test.js.
// Rodar:  npm test

const test = require('node:test');
const assert = require('node:assert/strict');
const Fluxo = require('../services/shopifyPedidoFluxo');
const Pedidos = require('../services/shopifyPedidos');
const Api = require('../services/shopifyApi');
const { stagingComMemoria, filaComMemoria, pedidoDaLoja, CLIENTE } = require('./apoio/lojaFalsa');

const LOJA = 'b2b';
const opc = { corte: 1001, simular: false };
const tres = [['008273', 1, 100], ['005519', 2, 50], ['008420', 3, 10]];
const horasAtras = (h) => new Date(Date.now() - h * 3600000);

// cena(): a loja com um pedido, a fila com a linha dele e o Protheus vazio.
function cena(t, pedido, linha, staging = {}) {
  const loja = { pedido };
  t.mock.method(Pedidos, 'buscarPorNumero', async () => loja.pedido);
  t.mock.method(Api, 'loja', () => ({ gql: async () => ({ tagsAdd: { userErrors: [] } }), checarUserErrors: () => {} }));
  const Pg = filaComMemoria([{ loja: LOJA, order_number: 1050, shopify_id: 'gid://shopify/Order/1050', ...linha }]);
  const Protheus = stagingComMemoria({ cliente: CLIENTE, ...staging });
  return { loja, Pg, Protheus, s: { Pg, Protheus }, linha: () => Pg.linha(LOJA, 1050) };
}

// A linha da fila como o registrar() a deixa para um pedido de R$ 230 sem frete.
const naFila = { status: 'aguardando_credito', motivo: 'x', cnpj: '52998224725', itens: 3, valor: '230.00', frete: '0.00', cond_pag: '000', forma_pag: '2' };
const manual = (over = {}) => pedidoDaLoja({ itens: tres, origem: 'manual', gateways: ['manual'], ...over });
const aprovar = (s) => Fluxo.decidir(s, LOJA, 1050, { aprovado: true, usuario: 'Financeiro', corte: 1001 });

// ---------------------------------------------------------------- envio inteiro
test('pedido de três itens: entra inteiro, guarda quantas linhas foram e só então confirma', async (t) => {
  const c = cena(t, pedidoDaLoja({ itens: tres }), { status: 'aprovado' });
  const r = await Fluxo.enviarAprovados(c.s, LOJA, opc);
  assert.equal(r.enviados, 1);
  assert.equal(c.Protheus.tab.length, 3);
  assert.deepEqual([c.linha().status, c.linha().linhas_enviadas], ['enviado', 3]);
  c.Protheus.numerar('098765');
  await Fluxo.conciliar(c.s, LOJA, {});
  assert.deepEqual([c.linha().status, c.linha().pedido_erp], ['confirmado', '098765']);
});

test('o log do envio guarda o que foi gravado', async (t) => {
  const c = cena(t, pedidoDaLoja({ itens: tres }), { status: 'aprovado' });
  await Fluxo.enviarAprovados(c.s, LOJA, opc);
  const log = c.Pg.logs.find((l) => l.acao === 'enviado').detalhe;
  assert.match(log, /3 linha\(s\) na SZ6010/);
  assert.match(log, /Z6_IDPORTAL 501050 · doc 52998224725 · cliente 012345 · cond 000\/forma 2/);
  assert.match(log, /008273 x1 @ 100, 005519 x2 @ 50, 008420 x3 @ 10/);
});

test('linha que sumiu da staging não deixa confirmar, mesmo com as outras numeradas', async (t) => {
  const c = cena(t, pedidoDaLoja({ itens: tres }), { status: 'aprovado' });
  await Fluxo.enviarAprovados(c.s, LOJA, opc);
  c.Protheus.tab.pop();
  c.Protheus.numerar('098765');
  const r = await Fluxo.conciliar(c.s, LOJA, {});
  assert.equal(r.confirmados, 0);
  assert.equal(c.linha().status, 'enviado');
  assert.equal(c.linha().erro, 'PARCIAL: foram enviadas 3 linha(s) e a SZ6010 tem 2 (pedido 098765): conferir no Protheus');
});

test('staging com outra quantidade de linhas: o pedido fica aprovado, com o erro à vista', async (t) => {
  const c = cena(t, pedidoDaLoja({ itens: tres }), { status: 'aprovado' }, { linhas: [{ id: 501050, produto: '008273', num: '' }] });
  const r = await Fluxo.enviarAprovados(c.s, LOJA, opc);
  assert.deepEqual([r.enviados, r.erros, c.linha().status], [0, 1, 'aprovado']);
  assert.match(c.linha().erro, /a staging tem 1 linha\(s\) do pedido 1050 e o pedido tem 3/);
});

// ---------------------------------------------------------------- pedido entrando aos poucos
test('parte das linhas numerada: espera 2 h, avisa, e confirma se o resto aparecer', async (t) => {
  const c = cena(t, pedidoDaLoja({ itens: tres }), { status: 'aprovado' });
  await Fluxo.enviarAprovados(c.s, LOJA, opc);
  c.Protheus.numerar('098765', 2);
  const r1 = await Fluxo.conciliar(c.s, LOJA, {});
  assert.deepEqual([r1.aguardando, r1.parciais, c.linha().erro], [1, 0, null]);      // a rotina pode estar no meio

  c.linha().enviado_em = horasAtras(2.5);
  const r2 = await Fluxo.conciliar(c.s, LOJA, {});
  assert.equal(r2.parciais, 1);
  assert.equal(c.linha().status, 'enviado');
  assert.match(c.linha().erro, /^PARCIAL: 2 de 3 itens viraram o pedido 098765/);
  await Fluxo.conciliar(c.s, LOJA, {});
  assert.equal(c.Pg.logs.filter((l) => /PARCIAL/.test(l.detalhe)).length, 1);         // sem repetir no log

  c.Protheus.numerar('098765');
  await Fluxo.conciliar(c.s, LOJA, {});
  assert.deepEqual([c.linha().status, c.linha().erro], ['confirmado', null]);
});

test('erro na conferência de um pedido não impede a dos outros', async (t) => {
  const c = cena(t, pedidoDaLoja(), { status: 'enviado', enviado_em: new Date(), linhas_enviadas: 1 });
  const Pg = filaComMemoria([
    { loja: LOJA, order_number: 1049, status: 'enviado', enviado_em: new Date(), linhas_enviadas: 1 },
    { loja: LOJA, order_number: 1050, status: 'enviado', enviado_em: new Date(), linhas_enviadas: 1, shopify_id: 'x' }]);
  c.Protheus.tab.push({ id: 501050, num: '098765' });
  const original = c.Protheus.connectAndQuery;
  c.Protheus.connectAndQuery = async (sql, p) => { if (p.id === 501049) throw new Error('rede'); return original(sql, p); };
  const r = await Fluxo.conciliar({ Pg, Protheus: c.Protheus }, LOJA, {});
  assert.deepEqual([r.confirmados, r.erros], [1, 1]);
  assert.deepEqual(r.detalhes, ['1049: rede']);
});

// ---------------------------------------------------------------- mudou depois de aprovado
test('aprovado pelo pagamento e reembolsado antes do envio: não vai ao ERP', async (t) => {
  const c = cena(t, pedidoDaLoja({ itens: tres, situacao: 'REFUNDED' }), { status: 'aprovado' });
  const r = await Fluxo.enviarAprovados(c.s, LOJA, opc);
  assert.deepEqual([r.enviados, r.devolvidos, c.Protheus.tab.length], [0, 1, 0]);
  assert.equal(c.linha().status, 'bloqueado');
  assert.match(c.linha().motivo, /reembolsado na loja/);
});

test('aprovado pelo Financeiro e sem mudança: é enviado', async (t) => {
  const c = cena(t, manual(), naFila);
  await aprovar(c.s);
  assert.deepEqual([c.linha().status, c.linha().decidido_por], ['aprovado', 'Financeiro']);
  const r = await Fluxo.enviarAprovados(c.s, LOJA, opc);
  assert.deepEqual([r.enviados, c.linha().status, c.Protheus.tab.length], [1, 'enviado', 3]);
});

test('pedido alterado na loja depois da aprovação volta para a análise, sem envio', async (t) => {
  const c = cena(t, manual(), naFila);
  await aprovar(c.s);
  c.loja.pedido = manual({ itens: [['008273', 5, 100], ['005519', 2, 50], ['008420', 3, 10]] });
  const r = await Fluxo.enviarAprovados(c.s, LOJA, opc);
  assert.deepEqual([r.enviados, r.devolvidos, c.Protheus.tab.length], [0, 1, 0]);
  assert.equal(c.linha().status, 'aguardando_credito');
  assert.equal(c.linha().motivo, 'mudou na loja depois da aprovação (total R$ 230.00 → R$ 630.00; itens): analisar de novo');
  assert.deepEqual([c.linha().decidido_por, c.linha().aprovado_foto, Number(c.linha().valor)], [null, null, 630]);
  await aprovar(c.s);                                                                  // aprovado de novo, com o valor novo
  assert.equal((await Fluxo.enviarAprovados(c.s, LOJA, opc)).enviados, 1);
});

test('troca de item com o mesmo total também volta para a análise', async (t) => {
  const c = cena(t, manual(), naFila);
  await aprovar(c.s);
  c.loja.pedido = manual({ itens: [['008273', 1, 100], ['005520', 2, 50], ['008420', 3, 10]] });
  await Fluxo.enviarAprovados(c.s, LOJA, opc);
  assert.equal(c.linha().motivo, 'mudou na loja depois da aprovação (itens): analisar de novo');
  assert.equal(c.Protheus.tab.length, 0);
});

test('aprovado pelo Financeiro e reembolsado na loja: bloqueado, sem envio', async (t) => {
  const c = cena(t, manual(), naFila);
  await aprovar(c.s);
  c.loja.pedido = manual({ situacao: 'REFUNDED' });
  await Fluxo.enviarAprovados(c.s, LOJA, opc);
  assert.deepEqual([c.linha().status, c.linha().decidido_por, c.Protheus.tab.length], ['bloqueado', null, 0]);
});

test('impedimento passageiro não derruba a aprovação: envia quando ele some', async (t) => {
  const c = cena(t, manual(), naFila);
  await aprovar(c.s);
  c.Protheus.bloqueados.push('005519');
  await Fluxo.enviarAprovados(c.s, LOJA, opc);
  assert.deepEqual([c.linha().status, c.linha().decidido_por], ['aprovado', 'Financeiro']);
  assert.match(c.linha().erro, /bloqueado\(s\) no Protheus: 005519/);
  c.Protheus.bloqueados.pop();
  await Fluxo.enviarAprovados(c.s, LOJA, opc);
  assert.deepEqual([c.linha().status, c.linha().erro], ['enviado', null]);
});

// ---------------------------------------------------------------- decisão
test('não aprova um pedido diferente do que estava na tela; atualiza a tela e pede de novo', async (t) => {
  const c = cena(t, manual({ frete: 20 }), naFila);
  await assert.rejects(aprovar(c.s), /o pedido mudou na loja \(total R\$ 230\.00 → R\$ 250\.00; frete R\$ 0\.00 → R\$ 20\.00\)\. Os dados da fila foram atualizados: confira e decida de novo/);
  assert.deepEqual([c.linha().status, Number(c.linha().valor), Number(c.linha().frete)], ['aguardando_credito', 250, 20]);
  await aprovar(c.s);
  assert.equal(c.linha().status, 'aprovado');
});

test('não aprova pedido reembolsado desde que entrou na fila', async (t) => {
  const c = cena(t, manual({ situacao: 'REFUNDED' }), naFila);
  await assert.rejects(aprovar(c.s), /não dá para aprovar: reembolsado na loja/);
  assert.equal(c.linha().status, 'aguardando_credito');
});

test('duas decisões ao mesmo tempo: só a primeira vale', async (t) => {
  const c = cena(t, manual(), naFila);
  const reprovar = Fluxo.decidir(c.s, LOJA, 1050, { aprovado: false, usuario: 'Outra pessoa', motivo: 'sem crédito', corte: 1001 });
  const r = await Promise.allSettled([reprovar, aprovar(c.s)]);
  assert.deepEqual(r.map((x) => x.status), ['fulfilled', 'rejected']);
  assert.match(r[1].reason.message, /já foi decidido por outra pessoa/);
  assert.deepEqual([c.linha().status, c.linha().decidido_por], ['reprovado', 'Outra pessoa']);
  assert.equal(c.Pg.logs.filter((l) => ['aprovado', 'reprovado'].includes(l.acao)).length, 1);
});
