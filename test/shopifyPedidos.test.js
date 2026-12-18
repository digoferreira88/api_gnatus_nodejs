// montar() por loja (services/shopifyPedidos.js): junta as regras puras com as consultas
// ao Protheus (SA1, SB1) e devolve o destino do pedido. Protheus falso, pedidos fictícios.
// Rodar:  npm test

const test = require('node:test');
const assert = require('node:assert/strict');
const Pedidos = require('../services/shopifyPedidos');

function protheusFalso(mapa) {
  const chamadas = [];
  return {
    chamadas,
    connectAndQuery: async (sql, params) => {
      chamadas.push({ sql, params });
      const chave = Object.keys(mapa).find((k) => sql.includes(k));
      return chave ? mapa[chave] : [];
    }
  };
}

const pixSite = { v: 1, modo: 'unica', descontoPixCents: 0, partes: [
  { formaId: 'pix', tipo: 'pix', origem: 'site', nome: 'PIX', parcelas: 1, valorCents: 10000, jurosCents: 0, integra: true }] };

function pedidoB2C(op = {}) {
  return {
    id: 'gid://shopify/Order/9001', name: '#1050', number: 1050, createdAt: '2026-12-18T10:00:00Z',
    displayFinancialStatus: op.situacao || 'PAID', cancelledAt: null, tags: op.tags || ['forca-de-vendas'],
    currentTotalPriceSet: { shopMoney: { amount: op.total || '100.00' } },
    totalShippingPriceSet: { shopMoney: { amount: op.freteCheio || '0.00' } },
    currentShippingPriceSet: { shopMoney: { amount: op.fretePago || '0.00' } },
    totalDiscountsSet: { shopMoney: { amount: '0.00' } },
    paymentGatewayNames: op.gateways || ['Getnet Pix'],
    customAttributes: op.semErp ? [] : [{ key: '_pagamento_erp', value: JSON.stringify(op.erp || pixSite) }],
    localizedFields: { nodes: [{ key: 'TAX_CREDENTIAL_BR', value: '529.982.247-25' }] },
    customer: { firstName: 'Ana', lastName: 'Teste', email: 'ana@exemplo.com',
      defaultAddress: { address1: 'Rua X, 282', city: 'Barretos', provinceCode: 'SP', zip: '14780-000' } },
    shippingAddress: { address1: 'Rua X, 282', city: 'Barretos', provinceCode: 'SP', zip: '14780-000' },
    shippingLines: { nodes: [] },
    lineItems: { pageInfo: { hasNextPage: !!op.hasNextPage }, nodes: [
      { sku: op.sku || '008273', name: 'Chicote', quantity: 1,
        originalUnitPriceSet: { shopMoney: { amount: '100.00' } }, discountAllocations: [] }] }
  };
}

const clienteSa1 = { cod: '012345', loja: '01', nome: 'ANA TESTE', bloqueado: '2', uf: 'SP', cep: '14780000' };
const sa1ESb1Ok = { SA1010: [clienteSa1], SB1010: [{ cod: '008273', bloq: '2' }] };
const opc = { loja: 'b2c', corte: 1001 };

test('sem-integracao não consulta o Protheus', async () => {
  const P = protheusFalso({});
  const m = await Pedidos.montar({ Protheus: P }, pedidoB2C({ tags: ['sem-integracao'] }), opc);
  assert.equal(m.destino.status, 'ignorado');
  assert.equal(m.pronto, false);
  assert.equal(P.chamadas.length, 0);
});

test('cliente novo da B2C com pix do site pago vai para aguardando_cadastro com os dados prontos', async () => {
  const P = protheusFalso({ SB1010: [{ cod: '008273', bloq: '2' }] });          // SA1 vazio
  const m = await Pedidos.montar({ Protheus: P }, pedidoB2C(), opc);
  assert.equal(m.destino.status, 'aguardando_cadastro');
  assert.equal(m.clienteFaltando, true);
  assert.equal(m.cadastro.cliente.cgc, '52998224725');
  assert.equal(m.payload.loja, 'b2c');
  assert.equal(m.pronto, false);
});

test('cliente existente, pix do site pago: aprovado e pronto com o payload da B2C', async () => {
  const m = await Pedidos.montar({ Protheus: protheusFalso(sa1ESb1Ok) }, pedidoB2C(), opc);
  assert.equal(m.destino.status, 'aprovado');
  assert.equal(m.pronto, true);
  assert.deepEqual(
    [m.payload.loja, m.payload.orderNumber, m.payload.cnpj, m.payload.clienteErp, m.payload.condPag, m.payload.formaPag, m.payload.tabelaPreco, m.payload.transportadora],
    ['b2c', 1050, '52998224725', '012345', '000', '2', '', 'FOB']);
  assert.deepEqual(m.payload.itens, [{ produto: '008273', quantidade: 1, preco: 100, precoCheio: 100, descricao: 'Chicote' }]);
});

test('pago com clique no painel (gateway manual) não é aprovado sozinho', async () => {
  const m = await Pedidos.montar({ Protheus: protheusFalso(sa1ESb1Ok) }, pedidoB2C({ gateways: ['manual'] }), opc);
  assert.equal(m.destino.status, 'aguardando_credito');
  assert.match(m.destino.motivo, /não confirmado pela Getnet/);
});

test('reembolsado na loja: bloqueado e não pronto', async () => {
  const m = await Pedidos.montar({ Protheus: protheusFalso(sa1ESb1Ok) }, pedidoB2C({ situacao: 'REFUNDED' }), opc);
  assert.deepEqual([m.destino.status, m.pronto], ['bloqueado', false]);
  assert.match(m.destino.motivo, /reembolsado na loja/);
});

// A tabela por gateway e faixa é da B2B. Na B2C as formas do checkout ainda não foram
// definidas (Q2 e Q5): usar a tabela da outra loja geraria vencimento errado.
test('compra no checkout do site da B2C para até o Financeiro definir a condição', async () => {
  const m = await Pedidos.montar({ Protheus: protheusFalso(sa1ESb1Ok) }, pedidoB2C({ semErp: true, gateways: ['Credit Credit Getnet'], total: '400.00' }), opc);
  assert.equal(m.destino.status, 'bloqueado');
  assert.match(m.destino.motivo, /forma de pagamento do site "Credit Credit Getnet" ainda sem condição definida para a loja B2C/);
  assert.deepEqual([m.payload.condPag, m.payload.formaPag], ['', '']);
});

test('na B2B o checkout segue pela tabela de gateway e faixa', async () => {
  const p = pedidoB2C({ semErp: true, gateways: ['Credit Credit Getnet'], total: '599.90', tags: [] });
  p.lineItems.nodes[0].originalUnitPriceSet.shopMoney.amount = '599.90';
  const m = await Pedidos.montar({ Protheus: protheusFalso(sa1ESb1Ok) }, p, { loja: 'b2b', corte: 1001 });
  assert.deepEqual([m.destino.status, m.payload.condPag, m.payload.formaPag], ['aprovado', '400', '3']);
});

test('mais de 100 linhas bloqueia', async () => {
  const m = await Pedidos.montar({ Protheus: protheusFalso(sa1ESb1Ok) }, pedidoB2C({ hasNextPage: true }), opc);
  assert.equal(m.destino.status, 'bloqueado');
  assert.match(m.destino.motivo, /mais de 100 linhas/);
});

test('CEP de entrega diferente do cadastro bloqueia na B2C', async () => {
  const m = await Pedidos.montar({ Protheus: protheusFalso({ ...sa1ESb1Ok, SA1010: [{ ...clienteSa1, cep: '01310100' }] }) }, pedidoB2C(), opc);
  assert.equal(m.destino.status, 'bloqueado');
  assert.match(m.destino.motivo, /endereço de entrega \(CEP 14780000\) diferente do cadastro no Protheus \(CEP 01310100\)/);
});

test('SKU composto bloqueia citando a Q1', async () => {
  const m = await Pedidos.montar({ Protheus: protheusFalso(sa1ESb1Ok) }, pedidoB2C({ sku: '16000002566-008273' }), opc);
  assert.equal(m.destino.status, 'bloqueado');
  assert.match(m.destino.motivo, /SKU composto sem regra \(Q1\)/);
});

test('documento divergente bloqueia na B2C', async () => {
  const p = pedidoB2C();
  p.customer.cpf = { value: '11144477735' };
  const m = await Pedidos.montar({ Protheus: protheusFalso(sa1ESb1Ok) }, p, opc);
  assert.equal(m.destino.status, 'bloqueado');
  assert.match(m.destino.motivo, /documento diverge/);
});

// Visto nos pedidos #1099 a #1101 da B2B: com frete grátis o totalShippingPriceSet
// continua trazendo o frete cheio.
test('frete grátis: vale o frete que o cliente pagou, não o de tabela', async () => {
  const m = await Pedidos.montar({ Protheus: protheusFalso(sa1ESb1Ok) }, pedidoB2C({ freteCheio: '29.69' }), opc);
  assert.deepEqual([m.destino.status, m.frete, m.payload.frete], ['aprovado', 0, 0]);
});

test('frete com desconto parcial entra no total e vai para o ERP', async () => {
  const m = await Pedidos.montar({ Protheus: protheusFalso(sa1ESb1Ok) }, pedidoB2C({ freteCheio: '29.69', fretePago: '10.00', total: '110.00' }), opc);
  assert.deepEqual([m.destino.status, m.payload.frete], ['aprovado', 10]);
});

test('a consulta pede o frete já com desconto', () => {
  assert.match(Pedidos.CAMPOS, /currentShippingPriceSet \{ shopMoney \{ amount \} \}/);
});

// ---------------------------------------------------------------- listagem
const Api = require('../services/shopifyApi');
function lojaPaginada(t, paginas) {
  const pedidas = [];
  t.mock.method(Api, 'loja', () => ({ gql: async (q, v) => {
    pedidas.push({ q, v });
    const i = pedidas.length - 1;
    return { orders: { nodes: paginas[i], pageInfo: { hasNextPage: i < paginas.length - 1, endCursor: `c${i}` } } };
  } }));
  return pedidas;
}

// Por data de criação, um pedido cancelado ou reembolsado depois de 7 dias nunca seria visto.
test('a lista é por data de alteração, para ver cancelamento e reembolso tardios', async (t) => {
  const pedidas = lojaPaginada(t, [[{ number: 1 }], [{ number: 2 }]]);
  const r = await Pedidos.listarDesde('b2c', { dias: 7, agora: new Date('2026-12-18T12:00:00Z') });
  assert.deepEqual(r, { pedidos: [{ number: 1 }, { number: 2 }], truncado: false });
  assert.equal(pedidas[0].v.q, 'updated_at:>=2026-12-11');
  assert.match(pedidas[0].q, /sortKey: UPDATED_AT/);
  assert.equal(pedidas[1].v.depois, 'c0');
});

test('a lista avisa quando bate no teto', async (t) => {
  lojaPaginada(t, [[{ number: 1 }, { number: 2 }], [{ number: 3 }]]);
  assert.deepEqual(await Pedidos.listarDesde('b2c', { max: 2 }), { pedidos: [{ number: 1 }, { number: 2 }], truncado: true });
});
