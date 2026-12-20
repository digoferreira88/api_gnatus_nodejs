// services/shopifyPedidos.js — lê o pedido da loja e monta o que vai para o Protheus.
//
// NÃO grava nada: monta, valida e explica. Quem grava, e só depois da liberação, é o
// services/protheusPedidoStaging.js (B2B, SZ6010) ou o services/shopifyPedidoVenda.js (B2C,
// PedidoVenda/incluir). Na B2C o payload leva também a TES de cada item, o que o Comercial
// definiu para a loja e o cadastro do cliente, que o Protheus usa se ele ainda não existir.
//
// Duas lojas (17/12/2026): B2B (`portal-gnatus`) e B2C (`ri01cu-za`). As decisões
// (documento, pagamento do app, destino, itens, cadastro) são puras e moram em
// services/shopifyPedidoRegras.js; aqui só se busca na loja e se consulta o Protheus.
//
// Onde mora cada dado no pedido (medido, não presumido):
//   documento -> ver Regras.extrairDocumento (checkout B2B, campo fiscal, metafield
//                gnatus.cpf do Customer, taxRegistrationId da empresa)
//   frete     -> `shippingLines[].source = "DATAFRETE"` na B2B, com o valor calculado
//   endereço  -> na B2B os `customAttributes.additional_info_*` trazem bairro, número e
//                complemento separados; senão, o shippingAddress
//   pagamento -> app: atributo `_pagamento_erp`; checkout: `paymentGatewayNames[0]` +
//                valor do pedido, via shopifyPagamento

const Api = require('./shopifyApi');
const Pagamento = require('./shopifyPagamento');
const Staging = require('./protheusPedidoStaging');
const Regras = require('./shopifyPedidoRegras');
const PedidoVenda = require('./shopifyPedidoVenda');
const { tesDoItem } = require('./shopifyTes');
const { lerMunicipios } = require('./ciospProtheus');
const { acharMunicipio } = require('./ciospProtheusProposta');

const trim = (v) => String(v == null ? '' : v).trim();
const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };

const CAMPOS = `
  id name number confirmationNumber createdAt updatedAt
  displayFinancialStatus displayFulfillmentStatus cancelledAt
  tags sourceName
  currentTotalPriceSet { shopMoney { amount currencyCode } }
  currentSubtotalPriceSet { shopMoney { amount } }
  currentShippingPriceSet { shopMoney { amount } }
  totalDiscountsSet { shopMoney { amount } }
  paymentGatewayNames
  note
  customAttributes { key value }
  localizedFields(first: 10) { nodes { key value } }
  customer {
    id displayName firstName lastName email phone
    cpf: metafield(namespace: "gnatus", key: "cpf") { value }
    cro: metafield(namespace: "gnatus", key: "cro") { value }
    croUf: metafield(namespace: "gnatus", key: "cro_uf") { value }
    genero: metafield(namespace: "gnatus", key: "genero") { value }
    nascimento: metafield(namespace: "gnatus", key: "data_nascimento") { value }
    bairro: metafield(namespace: "gnatus", key: "bairro") { value }
    defaultAddress { address1 address2 city provinceCode zip phone }
  }
  purchasingEntity {
    __typename
    ... on PurchasingCompany {
      company { id name externalId
        nomeFantasia: metafield(namespace: "gnatus", key: "nome_fantasia") { value }
        abertura: metafield(namespace: "gnatus", key: "data_abertura") { value } }
      location { id name taxRegistrationId
        ie: metafield(namespace: "gnatus", key: "inscricao_estadual") { value }
        suframa: metafield(namespace: "gnatus", key: "suframa") { value }
        bairro: metafield(namespace: "gnatus", key: "bairro") { value }
        billingAddress { address1 address2 city zoneCode zip phone } }
    }
  }
  shippingAddress { company address1 address2 city provinceCode zip countryCodeV2 phone }
  shippingLines(first: 5) { nodes { title code source
    originalPriceSet { shopMoney { amount } }
    discountedPriceSet { shopMoney { amount } } } }
  lineItems(first: 100) {
    pageInfo { hasNextPage }
    nodes {
      id sku name quantity
      originalUnitPriceSet { shopMoney { amount } }
      discountedUnitPriceSet { shopMoney { amount } }
      discountAllocations { allocatedAmountSet { shopMoney { amount } } } } }`;

// Só o necessário para saber se o pedido é novo ou foi cancelado. ⚠️ A Admin GraphQL
// recusa consulta com custo acima de 1.000 pontos: 50 pedidos com lineItems(first: 100)
// custam ~6.000. Por isso a listagem é leve e o pedido completo é lido um a um.
const CAMPOS_LEVES = 'id number cancelledAt displayFinancialStatus updatedAt';

const atributo = (pedido, chave) =>
  trim((pedido.customAttributes || []).find((a) => trim(a.key) === chave)?.value);

async function buscarPorNumero(loja, numero) {
  const d = await Api.loja(loja).gql(
    `query($q: String!) { orders(first: 5, query: $q) { nodes { ${CAMPOS} } } }`,
    { q: `name:#${numero}` });
  return (d?.orders?.nodes || []).find((o) => Number(o.number) === Number(numero)) || null;
}

const dataISO = (d) => d.toISOString().slice(0, 10);

// Pedidos ALTERADOS nos últimos `dias` (todo pedido novo entra nisso), campos leves. Pela
// data de criação, o cancelado ou reembolsado semanas depois da compra nunca seria visto.
async function listarDesde(loja, { dias = 7, max = 5000, agora = new Date() } = {}) {
  const desde = new Date(agora.getTime() - dias * 86400000);
  const q = `updated_at:>=${dataISO(desde)}`;
  const todos = [];
  let depois = null;
  let temMais = true;
  while (temMais && todos.length < max) {
    const d = await Api.loja(loja).gql(
      `query($q: String!, $depois: String) {
         orders(first: 100, after: $depois, query: $q, sortKey: UPDATED_AT) {
           nodes { ${CAMPOS_LEVES} } pageInfo { hasNextPage endCursor } } }`,
      { q, depois });
    const pagina = d?.orders;
    todos.push(...(pagina?.nodes || []));
    temMais = !!pagina?.pageInfo?.hasNextPage;
    depois = pagina?.pageInfo?.endCursor;
  }
  return { pedidos: todos.slice(0, max), truncado: temMais || todos.length > max };
}

// Cadastro do cliente da B2C, com o município no código da tabela do Protheus (CC2). Só
// procura o município de quem vai ser cadastrado. Protheus sem resposta é erro, e o pedido é
// tentado de novo: "não consegui ler" não pode virar "falta o município".
async function cadastroB2C(Protheus, pedido, documento, novo) {
  const { cliente, faltando } = Regras.montarCadastro(pedido, documento);
  if (novo && cliente.uf && cliente.municipio) {
    const lista = await lerMunicipios({ services: { Protheus } }, cliente.uf);
    if (!Array.isArray(lista)) throw new Error('não deu para ler os municípios no Protheus');
    cliente.cod_mun = acharMunicipio(lista, cliente.municipio)?.cod_mun || '';
    if (!cliente.cod_mun) faltando.push('cod_mun');
  }
  return { cliente, faltando };
}

// A TES de cada item, pelo produto e por quem compra. Devolve os motivos dos que não têm.
function porTes(itens, dados, comprador) {
  const erros = itens.filter((it) => dados[it.produto]).map((it) => {
    const { tes, erro } = tesDoItem(dados[it.produto], comprador);
    it.tes = tes;
    return erro;
  });
  return [...new Set(erros.filter(Boolean))];
}

// Monta o pedido pronto para o envio, com tudo que o impede explicitado, e o destino dele
// no fluxo (ignorado, bloqueado, aguardando_*, aprovado, recebido).
async function montar({ Protheus }, pedido, { loja = 'b2b', corte = null } = {}) {
  const avisos = [];
  const impedimentos = [];

  const numero = Number(pedido.number);
  const total = num(pedido?.currentTotalPriceSet?.shopMoney?.amount);
  // O frete que o cliente pagou: o totalShippingPriceSet ignora frete grátis e cupom.
  const frete = num(pedido?.currentShippingPriceSet?.shopMoney?.amount);
  const desconto = num(pedido?.totalDiscountsSet?.shopMoney?.amount);
  const gateways = (pedido.paymentGatewayNames || []).map(trim).filter(Boolean);
  const gateway = gateways[0] || '';
  const situacao = trim(pedido.displayFinancialStatus).toUpperCase();
  const tags = pedido.tags || [];
  const cancelado = !!pedido.cancelledAt;

  const documento = Regras.extrairDocumento(pedido);
  const pagamentoErp = Regras.lerPagamentoErp(pedido);
  const lido = Regras.itensDoPedido(pedido);
  const entrega = {
    cep: atributo(pedido, 'additional_info_shipping_zipcode') || trim(pedido?.shippingAddress?.zip),
    logradouro: atributo(pedido, 'additional_info_shipping_street') || trim(pedido?.shippingAddress?.address1),
    numero: atributo(pedido, 'additional_info_shipping_number'),
    complemento: atributo(pedido, 'additional_info_shipping_complement') || trim(pedido?.shippingAddress?.address2),
    bairro: atributo(pedido, 'additional_info_shipping_neighborhood'),
    cidade: atributo(pedido, 'additional_info_shipping_city') || trim(pedido?.shippingAddress?.city),
    uf: atributo(pedido, 'additional_info_shipping_province') || trim(pedido?.shippingAddress?.provinceCode)
  };

  const base = {
    loja, numero, nome: pedido.name, shopifyId: trim(pedido.id),
    confirmacao: trim(pedido.confirmationNumber), criadoEm: pedido.createdAt,
    situacaoFinanceira: situacao,
    gateway, gateways, tags, total, frete, desconto, documento, pagamentoErp, entrega,
    freteInfo: (pedido?.shippingLines?.nodes || []).map((s) => ({
      titulo: trim(s.title), codigo: trim(s.code), origem: trim(s.source),
      valor: num(s?.originalPriceSet?.shopMoney?.amount)
    }))
  };
  const b2c = loja === 'b2c';
  const payloadCom = (cliente, pag, cadastro) => ({
    loja,
    orderNumber: numero,
    cnpj: documento.usado,
    clienteErp: cliente?.achou ? cliente.codigo : '',
    condPag: pag?.ok ? pag.cond : '',
    formaPag: pag?.ok ? pag.forma : '',
    frete,
    itens: lido.itens,
    ...(b2c
      ? { ...PedidoVenda.configDaLoja(), tabelaPreco: '', clienteLoja: cliente?.achou ? cliente.loja : '', cliente: cadastro?.cliente || null }
      : { tabelaPreco: trim(process.env.SHOPIFY_TABELA_PRECO) || '007', transportadora: 'FOB' })
  });

  // Ignorado (sem-integracao, cancelado, antes do corte, forma que não integra) não
  // consulta o Protheus: não vai ao ERP de jeito nenhum.
  const ignorar = Regras.motivoIgnorar({ numero, corte, tags, cancelado, pagamentoErp });
  if (ignorar) {
    return {
      ...base, cliente: null, clienteFaltando: false, cadastro: null, pagamento: null, exigeCredito: false,
      payload: payloadCom(null, null), avisos, impedimentos,
      destino: { status: 'ignorado', motivo: ignorar }, pronto: false
    };
  }

  // --- documento ---
  for (const f of documento.fontes.filter((x) => !x.valido)) {
    avisos.push(`documento ${f.doc} (${f.origem}) inválido, ignorado`);
  }
  if (documento.divergem) {
    const lista = documento.fontes.filter((x) => x.valido).map((x) => `${x.origem} ${x.doc}`).join(' × ');
    // Na B2C quem compra é pessoa física ou empresa nova: documento que diverge é dúvida
    // sobre QUEM é o cliente, e a integração não escolhe. Na B2B segue o do checkout.
    if (b2c) impedimentos.push(`documento diverge: ${lista}`);
    else avisos.push(`documento diverge: ${lista} (usando ${documento.usado})`);
  }

  // --- cliente ---
  let cliente = null;
  let clienteFaltando = false;
  if (!documento.usado) {
    impedimentos.push('pedido sem CPF/CNPJ válido');
  } else {
    cliente = await Staging.resolverCliente(Protheus, documento.usado);
    if (!cliente.achou) clienteFaltando = true;
    else if (cliente.bloqueado) impedimentos.push(`cliente ${cliente.codigo} está BLOQUEADO no Protheus`);
  }
  const extId = trim(pedido?.purchasingEntity?.company?.externalId);
  if (cliente?.achou && extId && /^[A-Za-z0-9]+$/.test(extId) && extId !== cliente.codigo) {
    avisos.push(`empresa da loja aponta para o ERP ${extId}, mas o documento resolveu ${cliente.codigo}`);
  }
  let cadastro = null;
  if (documento.usado && b2c) cadastro = await cadastroB2C(Protheus, pedido, documento.usado, clienteFaltando);
  else if (clienteFaltando) cadastro = Regras.montarCadastro(pedido, documento.usado);

  // O ERP fatura e despacha para o endereço da SA1, que no cliente novo nasce do cadastro
  // da loja; o frete foi calculado para o do pedido. Na B2C (cliente final, um endereço)
  // divergência para o pedido.
  if (b2c && cliente) {
    const [cep, onde] = cliente.achou ? [cliente.cep, 'no Protheus'] : [cadastro.cliente.cep, 'na loja'];
    if (Regras.cepDiverge(entrega.cep, cep)) {
      impedimentos.push(`endereço de entrega (CEP ${entrega.cep.replace(/\D/g, '')}) diferente do cadastro ${onde} (CEP ${cep})`);
    }
  }

  // --- pagamento ---
  let pagamento = null;
  let pagamentoGateway = null;
  if (pagamentoErp && !pagamentoErp.erro) {
    pagamento = Pagamento.resolverApp(pagamentoErp, loja);
    if (!pagamento.ok) impedimentos.push(pagamento.motivo);
  } else if (!pagamentoErp && gateway.toLowerCase() !== 'manual') {
    // A tabela de gateway e faixa de valor é da B2B. As formas do checkout da B2C (Q5) e as
    // condições delas (Q2) ainda não foram definidas: o pedido para, não adivinhamos.
    pagamento = b2c
      ? { ok: false, motivo: `forma de pagamento do site "${gateway || '(vazia)'}" ainda sem condição definida para a loja B2C (Q2/Q5, Financeiro)` }
      : Pagamento.resolver(gateway, total);
    pagamentoGateway = pagamento;
    if (!pagamento.ok) impedimentos.push(pagamento.motivo);
  }

  // --- itens ---
  if (lido.maisDe100) impedimentos.push('pedido com mais de 100 linhas: a leitura traz só as 100 primeiras');
  if (lido.semSku.length) {
    impedimentos.push(`${lido.semSku.length} linha(s) sem SKU (${lido.semSku.join(', ')}): sem regra no ERP`);
  }
  if (lido.itens.length) {
    const prod = await Staging.conferirProdutos(Protheus, lido.itens.map((i) => i.produto));
    if (prod.faltando.length) {
      const composto = prod.faltando.some((c) => c.includes('-'));
      impedimentos.push(`produto(s) fora do Protheus: ${prod.faltando.join(', ')}${composto ? ' — SKU composto sem regra (Q1)' : ''}`);
    }
    if (prod.bloqueados.length) impedimentos.push(`produto(s) bloqueado(s) no Protheus: ${prod.bloqueados.join(', ')}`);
    const novo = cadastro?.cliente;
    const comprador = cliente?.achou ? cliente : { uf: novo?.uf, suframa: novo?.suframa, contribuinte: !!String(novo?.ie || '').replace(/\D/g, '') };
    // IE "ISENTO" é não contribuinte, como no Protheus. Cliente novo sem UF já para por falta
    // de cadastro.
    if (b2c && (cliente?.achou || comprador.uf)) impedimentos.push(...porTes(lido.itens, prod.dados, comprador));
  }
  // Linha sem SKU ou leitura cortada já explicam a diferença de total.
  const totalErro = Regras.conferirTotal({ soma: lido.soma, frete, total, unidades: lido.unidades });
  if (totalErro && !lido.semSku.length && !lido.maisDe100) impedimentos.push(totalErro);

  const payload = payloadCom(cliente, pagamento, cadastro);
  // Regras de quem envia (tamanho de campo, documento, faixa). Sem documento, o motivo já
  // está nos impedimentos.
  if (documento.usado) {
    for (const e of (b2c ? PedidoVenda : Staging).validar(payload)) if (!impedimentos.includes(e)) impedimentos.push(e);
  }

  const destino = Regras.decidirDestino({
    loja, numero, corte, tags, cancelado, situacao, gateways, pagamentoErp, pagamentoGateway,
    clienteFaltando, cadastroFaltando: cadastro?.faltando, impedimentos
  });

  return {
    ...base,
    cliente,
    clienteFaltando,
    cadastro: clienteFaltando ? cadastro : null,
    pagamento,
    exigeCredito: destino.status === 'aguardando_credito',
    payload,
    avisos,
    impedimentos,
    destino,
    pronto: !impedimentos.length && !['ignorado', 'bloqueado', 'aguardando_cadastro'].includes(destino.status)
  };
}

module.exports = { buscarPorNumero, listarDesde, montar, CAMPOS, CAMPOS_LEVES };
