// services/shopifyPedidos.js — lê o pedido da loja e monta o payload da SZ6010.
//
// NÃO grava nada: monta, valida e explica. Quem grava é o
// services/protheusPedidoStaging.js, e só depois da liberação.
//
// Regra de liberação (decisão do usuário 30/09):
//   - BOLETO  -> análise de crédito por um administrador antes de ir ao ERP
//   - PIX/CARTÃO -> callback da Getnet confirma o pagamento e segue automático
//
// Onde mora cada dado no pedido (medido no pedido real #1088, não presumido):
//   CNPJ      -> `customAttributes.additional_cpf_cnpj` (campo do CHECKOUT).
//                O `purchasingEntity.location.taxRegistrationId` do cadastro B2B veio
//                NULL, então ele é só reserva.
//   frete     -> `shippingLines[].source = "DATAFRETE"`, com o valor já calculado
//   endereço  -> os `customAttributes.additional_info_*` trazem bairro, número e
//                complemento SEPARADOS; o endereço padrão do Shopify não separa e o
//                Protheus precisa disso
//   pagamento -> `paymentGatewayNames[0]` + valor do pedido, via shopifyPagamento

const Api = require('./shopifyApi');
const Pagamento = require('./shopifyPagamento');
const Staging = require('./protheusPedidoStaging');

const trim = (v) => String(v == null ? '' : v).trim();
const soDig = (v) => String(v == null ? '' : v).replace(/\D/g, '');
const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };

const CAMPOS = `
  id name number confirmationNumber createdAt
  displayFinancialStatus displayFulfillmentStatus cancelledAt
  currentTotalPriceSet { shopMoney { amount currencyCode } }
  currentSubtotalPriceSet { shopMoney { amount } }
  totalShippingPriceSet { shopMoney { amount } }
  totalDiscountsSet { shopMoney { amount } }
  discountApplications(first: 10) { nodes {
    allocationMethod targetSelection targetType
    value { __typename ... on MoneyV2 { amount } ... on PricingPercentageValue { percentage } } } }
  paymentGatewayNames
  note
  customAttributes { key value }
  customer { id displayName email }
  purchasingEntity {
    __typename
    ... on PurchasingCompany {
      company { id name externalId }
      location { id name taxRegistrationId } }
  }
  shippingAddress { company address1 address2 city provinceCode zip countryCodeV2 phone }
  shippingLines(first: 5) { nodes { title code source
    originalPriceSet { shopMoney { amount } }
    discountedPriceSet { shopMoney { amount } } } }
  lineItems(first: 100) { nodes {
    id sku name quantity
    originalUnitPriceSet { shopMoney { amount } }
    discountedUnitPriceSet { shopMoney { amount } }
    totalDiscountSet { shopMoney { amount } } } }`;

const atributo = (pedido, chave) =>
  trim((pedido.customAttributes || []).find((a) => trim(a.key) === chave)?.value);

async function buscarPorNumero(numero) {
  const d = await Api.gql(
    `query($q: String!) { orders(first: 5, query: $q) { nodes { ${CAMPOS} } } }`,
    { q: `name:#${numero}` });
  return (d?.orders?.nodes || []).find((o) => Number(o.number) === Number(numero)) || null;
}

async function listarRecentes(qtd = 10, filtro = '') {
  const d = await Api.gql(
    `query($n: Int!, $q: String) { orders(first: $n, query: $q, sortKey: CREATED_AT, reverse: true) {
       nodes { ${CAMPOS} } } }`, { n: qtd, q: filtro || null });
  return d?.orders?.nodes || [];
}

// Documento do comprador. O checkout é a fonte; o cadastro B2B é reserva. Quando os
// dois existem e divergem, devolvemos os dois — quem decide não é o integrador.
function extrairDocumento(pedido) {
  const doCheckout = soDig(atributo(pedido, 'additional_cpf_cnpj'));
  const doCadastro = soDig(pedido?.purchasingEntity?.location?.taxRegistrationId);
  const divergem = !!doCheckout && !!doCadastro && doCheckout !== doCadastro;
  return { doCheckout, doCadastro, usado: doCheckout || doCadastro, divergem };
}

// Monta o pedido pronto para a staging, com tudo que impede o envio explicitado.
async function montar({ Protheus }, pedido) {
  const avisos = [];
  const impedimentos = [];

  const numero = Number(pedido.number);
  const total = num(pedido?.currentTotalPriceSet?.shopMoney?.amount);
  const frete = num(pedido?.totalShippingPriceSet?.shopMoney?.amount);
  const desconto = num(pedido?.totalDiscountsSet?.shopMoney?.amount);
  const gateway = (pedido.paymentGatewayNames || [])[0] || '';

  if (pedido.cancelledAt) impedimentos.push('pedido cancelado na loja');

  // --- cliente ---
  const doc = extrairDocumento(pedido);
  if (doc.divergem) {
    avisos.push(`documento diverge: checkout ${doc.doCheckout} × cadastro B2B ${doc.doCadastro} (usando o do checkout)`);
  }
  let cliente = null;
  if (!doc.usado) impedimentos.push('pedido sem CPF/CNPJ (nem no checkout nem no cadastro B2B)');
  else {
    cliente = await Staging.resolverCliente(Protheus, doc.usado);
    if (!cliente.achou) impedimentos.push(`cliente não resolvido: ${cliente.motivo}`);
    else if (cliente.bloqueado) impedimentos.push(`cliente ${cliente.codigo} está BLOQUEADO no Protheus`);
  }

  // O externalId da empresa é o vínculo conferido no cadastro. Se existir e divergir
  // do que o CNPJ resolveu, é sinal de cadastro desatualizado — não escolhemos.
  const extId = trim(pedido?.purchasingEntity?.company?.externalId);
  if (cliente?.achou && extId && /^[A-Za-z0-9]+$/.test(extId) && extId !== cliente.codigo) {
    avisos.push(`empresa da loja aponta para o ERP ${extId}, mas o CNPJ resolveu ${cliente.codigo}`);
  }

  // --- pagamento ---
  const pag = Pagamento.resolver(gateway, total);
  if (!pag.ok) impedimentos.push(pag.motivo);

  // --- itens ---
  const itens = (pedido?.lineItems?.nodes || []).map((li) => ({
    produto: trim(li.sku),
    quantidade: num(li.quantity),
    // preço COM desconto: é o que o cliente pagou de fato por unidade
    preco: num(li?.discountedUnitPriceSet?.shopMoney?.amount),
    precoCheio: num(li?.originalUnitPriceSet?.shopMoney?.amount),
    descricao: trim(li.name)
  }));
  const semSku = itens.filter((i) => !i.produto);
  if (semSku.length) impedimentos.push(`${semSku.length} item(ns) sem SKU — não dá para identificar o produto no Protheus`);

  const payload = {
    orderNumber: numero,
    cnpj: doc.usado,
    clienteErp: cliente?.achou ? cliente.codigo : '',
    condPag: pag.ok ? pag.cond : '',
    formaPag: pag.ok ? pag.forma : '',
    tabelaPreco: trim(process.env.SHOPIFY_TABELA_PRECO) || '007',
    transportadora: 'FOB',
    frete,
    itens: itens.filter((i) => i.produto)
  };

  // Valida contra as regras da staging (tamanho de campo, documento, itens).
  impedimentos.push(...Staging.validar(payload));

  return {
    numero,
    nome: pedido.name,
    confirmacao: trim(pedido.confirmationNumber),
    criadoEm: pedido.createdAt,
    situacaoFinanceira: pedido.displayFinancialStatus,
    gateway,
    total, frete, desconto,
    pagamento: pag,
    exigeCredito: !!pag.exigeCredito,
    documento: doc,
    cliente,
    entrega: {
      cep: atributo(pedido, 'additional_info_shipping_zipcode') || trim(pedido?.shippingAddress?.zip),
      logradouro: atributo(pedido, 'additional_info_shipping_street') || trim(pedido?.shippingAddress?.address1),
      numero: atributo(pedido, 'additional_info_shipping_number'),
      complemento: atributo(pedido, 'additional_info_shipping_complement'),
      bairro: atributo(pedido, 'additional_info_shipping_neighborhood'),
      cidade: atributo(pedido, 'additional_info_shipping_city') || trim(pedido?.shippingAddress?.city),
      uf: atributo(pedido, 'additional_info_shipping_province') || trim(pedido?.shippingAddress?.provinceCode)
    },
    freteInfo: (pedido?.shippingLines?.nodes || []).map((s) => ({
      titulo: trim(s.title), codigo: trim(s.code), origem: trim(s.source),
      valor: num(s?.originalPriceSet?.shopMoney?.amount)
    })),
    payload,
    avisos,
    impedimentos,
    pronto: impedimentos.length === 0
  };
}

module.exports = { buscarPorNumero, listarRecentes, montar, extrairDocumento, CAMPOS };
