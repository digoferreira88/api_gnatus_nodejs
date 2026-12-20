// montar() por loja (services/shopifyPedidos.js): junta as regras puras com as consultas
// ao Protheus (SA1, SB1) e devolve o destino do pedido. Protheus falso, pedidos fictícios.
// Rodar:  npm test

const test = require('node:test');
const assert = require('node:assert/strict');
const Pedidos = require('../services/shopifyPedidos');

// O que o Comercial define para a loja (shopifyPedidoVenda.configDaLoja).
Object.assign(process.env, { SHOPIFY_B2C_TIPO_GNATUS: 'DIG', SHOPIFY_B2C_VENDEDOR: '000091', SHOPIFY_B2C_TRANSPORTADORA: '000001' });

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
    customer: { firstName: 'Ana', lastName: 'Teste', email: 'ana@exemplo.com', phone: '+5516999998888',
      genero: { value: 'F' }, nascimento: { value: '1990-05-17' }, bairro: { value: 'Centro' },
      defaultAddress: { address1: 'Rua X, 282', city: 'Barretos', provinceCode: 'SP', zip: '14780-000' } },
    shippingAddress: { address1: 'Rua X, 282', city: 'Barretos', provinceCode: 'SP', zip: '14780-000' },
    shippingLines: { nodes: [] },
    lineItems: { pageInfo: { hasNextPage: !!op.hasNextPage }, nodes: [
      { sku: op.sku || '008273', name: 'Chicote', quantity: 1,
        originalUnitPriceSet: { shopMoney: { amount: '100.00' } }, discountAllocations: [] }] }
  };
}

const clienteSa1 = { cod: '012345', loja: '01', nome: 'ANA TESTE', bloqueado: '2', uf: 'SP', cep: '14780000' };
const chicote = { cod: '008273', bloq: '2', descricao: 'CHICOTE', tipo: 'MR', ipi: 0, origem: '0' };
const barretos = [{ cod_mun: '05500', nome: 'BARRETOS' }];
const sa1ESb1Ok = { SA1010: [clienteSa1], SB1010: [chicote] };
const clienteNovo = { SB1010: [chicote], CC2010: barretos };                  // SA1 vazio
const opc = { loja: 'b2c', corte: 1001 };

test('sem-integracao não consulta o Protheus', async () => {
  const P = protheusFalso({});
  const m = await Pedidos.montar({ Protheus: P }, pedidoB2C({ tags: ['sem-integracao'] }), opc);
  assert.equal(m.destino.status, 'ignorado');
  assert.equal(m.pronto, false);
  assert.equal(P.chamadas.length, 0);
});

test('cliente novo da B2C com os dados completos: aprovado, e o cadastro vai junto no pedido', async () => {
  const m = await Pedidos.montar({ Protheus: protheusFalso(clienteNovo) }, pedidoB2C(), opc);
  assert.deepEqual([m.destino.status, m.pronto, m.clienteFaltando], ['aprovado', true, true]);
  assert.deepEqual([m.payload.clienteErp, m.payload.clienteLoja], ['', '']);
  const c = m.payload.cliente;
  assert.deepEqual([c.cgc, c.genero, c.data_nascimento, c.bairro, c.cod_mun], ['52998224725', 'F', '1990-05-17', 'Centro', '05500']);
  assert.deepEqual(m.cadastro, { cliente: c, faltando: [] });
});

test('cliente novo da B2C sem gênero e bairro: aguardando_cadastro, com o que falta', async () => {
  const p = pedidoB2C();
  delete p.customer.genero;
  delete p.customer.bairro;
  const m = await Pedidos.montar({ Protheus: protheusFalso(clienteNovo) }, p, opc);
  assert.deepEqual([m.destino.status, m.pronto], ['aguardando_cadastro', false]);
  assert.equal(m.destino.motivo, 'cliente novo, falta para o cadastro: bairro, gênero');
  assert.deepEqual(m.cadastro.faltando, ['bairro', 'genero']);
});

test('cidade que não existe na tabela do Protheus falta no cadastro', async () => {
  const m = await Pedidos.montar({ Protheus: protheusFalso({ ...clienteNovo, CC2010: [{ cod_mun: '50308', nome: 'SAO PAULO' }] }) }, pedidoB2C(), opc);
  assert.equal(m.destino.motivo, 'cliente novo, falta para o cadastro: município na tabela do Protheus');
});

// "Não consegui ler" não pode virar "município não existe": o pedido pararia à toa.
test('sem resposta do Protheus para os municípios é erro, não dado faltando', async () => {
  const P = protheusFalso(clienteNovo);
  const original = P.connectAndQuery;
  P.connectAndQuery = async (sql, p) => { if (sql.includes('CC2010')) throw new Error('rede'); return original(sql, p); };
  await assert.rejects(Pedidos.montar({ Protheus: P }, pedidoB2C(), opc), /municípios no Protheus/);
});

// O Protheus entrega no endereço do cadastro, que nasce do endereço do cliente na loja.
test('cliente novo com entrega em outro CEP bloqueia', async () => {
  const p = pedidoB2C();
  p.shippingAddress.zip = '01310-100';
  const m = await Pedidos.montar({ Protheus: protheusFalso(clienteNovo) }, p, opc);
  assert.equal(m.destino.status, 'bloqueado');
  assert.match(m.destino.motivo, /endereço de entrega \(CEP 01310100\) diferente do cadastro na loja \(CEP 14780000\)/);
});

test('na B2B cliente fora do Protheus continua bloqueado, sem consultar município', async () => {
  const P = protheusFalso(clienteNovo);
  const m = await Pedidos.montar({ Protheus: P }, pedidoB2C({ tags: [] }), { loja: 'b2b', corte: 1001 });
  assert.equal(m.destino.status, 'bloqueado');
  assert.match(m.destino.motivo, /cliente não cadastrado no Protheus/);
  assert.equal(m.pronto, false);
  assert.ok(!P.chamadas.some((c) => c.sql.includes('CC2010')));
});

test('cliente existente, pix do site pago: aprovado e pronto com o payload da B2C', async () => {
  const m = await Pedidos.montar({ Protheus: protheusFalso(sa1ESb1Ok) }, pedidoB2C(), opc);
  assert.equal(m.destino.status, 'aprovado');
  assert.equal(m.pronto, true);
  assert.deepEqual(
    [m.payload.loja, m.payload.orderNumber, m.payload.cnpj, m.payload.clienteErp, m.payload.clienteLoja, m.payload.condPag, m.payload.formaPag],
    ['b2c', 1050, '52998224725', '012345', '01', '001', '2']);
  assert.deepEqual([m.payload.tipoGnatus, m.payload.vendedor, m.payload.transportadora], ['DIG', '000091', '000001']);
  assert.deepEqual(m.payload.itens, [{ produto: '008273', quantidade: 1, preco: 100, precoCheio: 100, descricao: 'Chicote', tes: '531' }]);
});

test('a TES usa a UF e o contribuinte do cadastro no Protheus', async () => {
  const computador = { cod: '008027', bloq: '2', descricao: 'COMPUTADOR', tipo: 'MR', ipi: 0, origem: '0' };
  const tes = async (cliente) => {
    const m = await Pedidos.montar({ Protheus: protheusFalso({ SA1010: [{ ...clienteSa1, ...cliente }], SB1010: [computador] }) }, pedidoB2C({ sku: '008027' }), opc);
    return m.payload.itens[0].tes;
  };
  assert.deepEqual([await tes({ contrib: '1' }), await tes({ contrib: '2' })], ['623', '531']);
});

const compraDe = (taxRegistrationId, ie = '') => ({
  company: { name: 'Clínica Exemplo Ltda', abertura: { value: '2015-03-02' } },
  location: { taxRegistrationId, ie: { value: ie }, bairro: { value: 'Centro' },
    billingAddress: { address1: 'Rua X, 282', city: 'Barretos', zoneCode: 'SP', zip: '14780-000', phone: '+551633334444' } }
});

// O Protheus trata "ISENTO" como não contribuinte; a TES precisa dizer o mesmo.
test('empresa nova com IE "ISENTO" recebe TES de não contribuinte', async () => {
  const computador = { cod: '008027', bloq: '2', descricao: 'COMPUTADOR', tipo: 'MR', ipi: 0, origem: '0' };
  const tes = async (ie) => {
    const p = { ...pedidoB2C({ sku: '008027' }), localizedFields: { nodes: [] }, purchasingEntity: compraDe('11222333000181', ie) };
    const m = await Pedidos.montar({ Protheus: protheusFalso({ SB1010: [computador], CC2010: barretos }) }, p, opc);
    assert.equal(m.destino.status, 'aprovado', m.destino.motivo);
    return m.payload.itens[0].tes;
  };
  assert.deepEqual([await tes('ISENTO'), await tes(''), await tes('123.456.789.110')], ['531', '531', '623']);
});

// Sem isto, a venda da empresa sairia no nome e no CPF de quem fez a compra.
test('compra de empresa sem CNPJ válido para, mesmo com o CPF do contato à mão', async () => {
  for (const [fiscal, Protheus] of [[[], clienteNovo], [[{ key: 'TAX_CREDENTIAL_BR', value: '529.982.247-25' }], clienteNovo],
    [[{ key: 'TAX_CREDENTIAL_BR', value: '529.982.247-25' }], sa1ESb1Ok]]) {
    const p = { ...pedidoB2C(), localizedFields: { nodes: fiscal }, purchasingEntity: compraDe('') };
    p.customer.cpf = { value: '529.982.247-25' };
    const m = await Pedidos.montar({ Protheus: protheusFalso(Protheus) }, p, opc);
    assert.equal(m.destino.status, 'bloqueado');
    assert.match(m.destino.motivo, /sem CPF\/CNPJ válido|compra de empresa com CPF/);
  }
});

test('CNPJ sem empresa na loja: só passa se o cliente já existe no Protheus', async () => {
  const p = { ...pedidoB2C(), localizedFields: { nodes: [{ key: 'TAX_CREDENTIAL_BR', value: '11.222.333/0001-81' }] } };
  const novo = await Pedidos.montar({ Protheus: protheusFalso(clienteNovo) }, p, opc);
  assert.equal(novo.destino.status, 'bloqueado');
  assert.match(novo.destino.motivo, /CNPJ de cliente novo sem empresa cadastrada na loja/);
  const existente = await Pedidos.montar({ Protheus: protheusFalso(sa1ESb1Ok) }, p, opc);
  assert.equal(existente.destino.status, 'aprovado');
});

test('item sem TES definida bloqueia com o motivo', async () => {
  const m = await Pedidos.montar({ Protheus: protheusFalso({ ...sa1ESb1Ok, SA1010: [{ ...clienteSa1, suframa: '123456' }] }) }, pedidoB2C(), opc);
  assert.equal(m.destino.status, 'bloqueado');
  assert.match(m.destino.motivo, /TES da Zona Franca a definir/);
});

test('sem tipo, vendedor ou transportadora definidos no .env a loja não envia', async () => {
  delete process.env.SHOPIFY_B2C_VENDEDOR;
  const m = await Pedidos.montar({ Protheus: protheusFalso(sa1ESb1Ok) }, pedidoB2C(), opc);
  process.env.SHOPIFY_B2C_VENDEDOR = '000091';
  assert.equal(m.destino.status, 'bloqueado');
  assert.match(m.destino.motivo, /falta definir para a loja B2C: vendedor \(SHOPIFY_B2C_VENDEDOR no \.env\)/);
});

test('a B2B segue com a tabela de preço, o FOB e sem TES: quem põe é a rotina da SZ6010', async () => {
  const m = await Pedidos.montar({ Protheus: protheusFalso(sa1ESb1Ok) }, pedidoB2C({ tags: [] }), { loja: 'b2b', corte: 1001 });
  assert.deepEqual([m.payload.tabelaPreco, m.payload.transportadora, m.payload.condPag], ['007', 'FOB', '000']);
  assert.ok(!('tes' in m.payload.itens[0]) && !('cliente' in m.payload));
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

test('a consulta pede os dados do cadastro que o app grava', () => {
  for (const chave of ['genero', 'data_nascimento', 'data_abertura']) assert.match(Pedidos.CAMPOS, new RegExp(`key: "${chave}"`));
  assert.equal(Pedidos.CAMPOS.match(/bairro: metafield/g).length, 2);          // cliente e local da empresa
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
