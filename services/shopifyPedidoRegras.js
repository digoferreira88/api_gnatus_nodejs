// services/shopifyPedidoRegras.js — regras PURAS do pedido da loja Shopify (B2B e B2C).
//
// Nada aqui fala com Shopify, Protheus ou Postgres: recebe o pedido como a Admin API
// devolve (campos de services/shopifyPedidos.js CAMPOS) e decide. Quem consulta e grava
// é shopifyPedidos.montar() e shopifyPedidoFluxo.js. Testes: test/shopifyPedidoRegras.test.js.
//
// Desenho: docs/superpowers/specs/2026-12-17-shopify-b2c-integracao-design.md (pasta Intra).

const { digitosValidos } = require('./protheusPedidoStaging');

const trim = (v) => String(v == null ? '' : v).trim();
const soDig = (v) => String(v == null ? '' : v).replace(/\D/g, '');
const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
const arred2 = (v) => Math.round((Number(v) + Number.EPSILON) * 100) / 100;
const valor = (set) => num(set?.shopMoney?.amount);
const nos = (c) => (Array.isArray(c) ? c : (c?.nodes || []));

const atributo = (pedido, chave) =>
  trim((pedido?.customAttributes || []).find((a) => trim(a.key) === chave)?.value);

// ---------------------------------------------------------------------------
// DOCUMENTO do comprador. Ordem das fontes:
//   checkout -> atributo additional_cpf_cnpj (app de CPF/CNPJ do checkout B2B)
//   fiscal   -> localizedFields TAX_CREDENTIAL_BR (campo fiscal do checkout e do app)
//   cadastro -> metafield gnatus.cpf do Customer (o app grava; o pedido de registro
//               não traz o campo fiscal)
//   empresa  -> taxRegistrationId da CompanyLocation (cadastro B2B)
// Documento com dígito verificador errado não conta: CPF/CNPJ zerado casa com cliente
// real na SA1 (ver protheusPedidoStaging.digitosValidos).
function extrairDocumento(pedido) {
  const fiscal = nos(pedido?.localizedFields).find((f) => trim(f.key) === 'TAX_CREDENTIAL_BR')?.value;
  const candidatos = [
    ['checkout', atributo(pedido, 'additional_cpf_cnpj')],
    ['fiscal', fiscal],
    ['cadastro', pedido?.customer?.cpf?.value],
    ['empresa', pedido?.purchasingEntity?.location?.taxRegistrationId]
  ];
  const fontes = candidatos
    .map(([origem, v]) => ({ origem, doc: soDig(v) }))
    .filter((f) => f.doc)
    .map((f) => ({ ...f, valido: digitosValidos(f.doc) }));
  const validos = fontes.filter((f) => f.valido);
  return {
    fontes,
    usado: validos[0]?.doc || '',
    divergem: new Set(validos.map((f) => f.doc)).size > 1
  };
}

// ---------------------------------------------------------------------------
// PAGAMENTO ESTRUTURADO gravado pelo app Força de Vendas (atributo _pagamento_erp,
// PR #1 em franquiagnatus/forca-de-vendas). Valores do app vêm em centavos.
function lerPagamentoErp(pedido) {
  const bruto = atributo(pedido, '_pagamento_erp');
  if (!bruto) return null;
  let j;
  try { j = JSON.parse(bruto); } catch { return { erro: '_pagamento_erp ilegível' }; }
  if (!j || typeof j !== 'object') return { erro: '_pagamento_erp ilegível' };
  if (j.v !== 1) return { erro: `formato de pagamento desconhecido (v=${j.v})` };
  if (!Array.isArray(j.partes)) return { erro: '_pagamento_erp sem partes' };
  return {
    v: 1,
    modo: trim(j.modo),
    descontoPix: arred2(num(j.descontoPixCents) / 100),
    partes: j.partes.map((p) => ({
      formaId: trim(p.formaId),
      tipo: trim(p.tipo),
      origem: trim(p.origem),
      nome: trim(p.nome),
      parcelas: num(p.parcelas) || 1,
      valor: arred2(num(p.valorCents) / 100),
      juros: arred2(num(p.jurosCents) / 100),
      integra: p.integra !== false
    }))
  };
}

// ---------------------------------------------------------------------------
// DESTINO do pedido.
const M = {
  CORTE: 'anterior à integração',
  REGISTRO: 'venda só de registro (sem-integracao): o canal entrega e cobra',
  CANCELADO: 'cancelado na loja',
  NAO_INTEGRA: 'forma de pagamento que não integra com a Gnatus',
  SEM_ERP: 'pedido do app sem pagamento estruturado (_pagamento_erp)',
  CLIENTE: 'cliente não cadastrado no Protheus',
  CREDITO: 'boleto/financiamento: análise de crédito',
  MANUAL: 'pagamento manual: conferir o recebimento',
  BOLETO: 'boleto: análise de crédito',
  PAGO: 'pagamento confirmado',
  CONFERIR: 'pagamento não confirmado pela Getnet: conferir o recebimento',
  ESPERANDO: 'aguardando a confirmação do pagamento'
};

function motivoIgnorar({ numero, corte, tags, cancelado, pagamentoErp }) {
  if (corte != null && num(numero) < num(corte)) return M.CORTE;
  if ((tags || []).some((t) => trim(t).toLowerCase() === 'sem-integracao')) return M.REGISTRO;
  if (cancelado) return M.CANCELADO;
  if ((pagamentoErp?.partes || []).some((p) => p.integra === false)) return M.NAO_INTEGRA;
  return null;
}

// Situação do pagamento na loja (displayFinancialStatus). Só estas ainda podem virar PAID
// sozinhas; qualquer outra parada em "recebido" seria um pedido esquecido, sem alerta.
const ESPERANDO_PAGAMENTO = ['PENDING', 'AUTHORIZED', 'EXPIRED'];
const ESTORNO = {
  REFUNDED: 'reembolsado na loja',
  PARTIALLY_REFUNDED: 'reembolsado em parte na loja',
  VOIDED: 'pagamento anulado na loja'
};
const estornado = (situacao) => !!ESTORNO[trim(situacao).toUpperCase()];
function motivoSituacao(situacao) {
  const s = trim(situacao).toUpperCase();
  if (ESTORNO[s]) return `${ESTORNO[s]} (${s})`;
  if (s === 'PARTIALLY_PAID') return 'pago só em parte na loja (PARTIALLY_PAID)';
  return `situação do pagamento desconhecida na loja (${s || 'vazia'})`;
}

const ehManual = (gateway) => trim(gateway).toLowerCase() === 'manual';
// PAID também sai do "Marcar como pago" do painel da Shopify. Só a Getnet, sozinha, vale
// como confirmação do dinheiro (D9).
const confirmadoPelaGetnet = (gateways) =>
  (gateways || []).length > 0 && gateways.every((g) => /getnet/i.test(trim(g)));

// Pix e cartão do site: andam sem ninguém decidir, se a Getnet confirmou.
function destinoDoSite(situacao, gateways) {
  const s = trim(situacao).toUpperCase();
  if (ESPERANDO_PAGAMENTO.includes(s)) return { status: 'recebido', motivo: M.ESPERANDO };
  if (s !== 'PAID') return { status: 'bloqueado', motivo: motivoSituacao(s) };
  return confirmadoPelaGetnet(gateways)
    ? { status: 'aprovado', motivo: M.PAGO }
    : { status: 'aguardando_credito', motivo: M.CONFERIR };
}

function decidirDestino({ loja, numero, corte, tags, cancelado, situacao, gateways, pagamentoErp,
                          pagamentoGateway, clienteFaltando, impedimentos }) {
  const ignorar = motivoIgnorar({ numero, corte, tags, cancelado, pagamentoErp });
  if (ignorar) return { status: 'ignorado', motivo: ignorar };

  const bloqueios = [...(impedimentos || [])];
  if (pagamentoErp?.erro) bloqueios.push(pagamentoErp.erro);
  if (!pagamentoErp && ehManual((gateways || [])[0])) bloqueios.push(M.SEM_ERP);
  if (estornado(situacao)) bloqueios.push(motivoSituacao(situacao));
  if (bloqueios.length) {
    if (clienteFaltando) bloqueios.push(M.CLIENTE);
    return { status: 'bloqueado', motivo: bloqueios.join(' | ') };
  }

  if (clienteFaltando) {
    // Na B2C o cliente nasce na loja e vai ao Protheus pelo REST do Diego (ou à mão).
    // Na B2B os clientes vêm do Protheus: faltar é erro de cadastro.
    return { status: loja === 'b2c' ? 'aguardando_cadastro' : 'bloqueado', motivo: M.CLIENTE };
  }

  if (pagamentoErp) {
    const partes = pagamentoErp.partes || [];
    if (partes.some((p) => p.tipo === 'boleto' || p.tipo === 'financiamento')) return { status: 'aguardando_credito', motivo: M.CREDITO };
    // "Pago" de forma manual é um clique no painel da Shopify: o financeiro confere (D9).
    if (partes.some((p) => p.origem !== 'site')) return { status: 'aguardando_credito', motivo: M.MANUAL };
    return destinoDoSite(situacao, gateways);
  }

  if (pagamentoGateway?.exigeCredito) return { status: 'aguardando_credito', motivo: M.BOLETO };
  return destinoDoSite(situacao, gateways);
}

// ---------------------------------------------------------------------------
// ITENS. O preço unitário é o que o cliente pagou: a Shopify já distribui o desconto
// do pedido inteiro (o do Pix) entre as linhas em discountAllocations.
function itensDoPedido(pedido) {
  const li = pedido?.lineItems || {};
  const itens = [];
  const semSku = [];
  for (const n of nos(li)) {
    const produto = trim(n.sku);
    const quantidade = num(n.quantity);
    const cheio = valor(n.originalUnitPriceSet);
    const desconto = (n.discountAllocations || []).reduce((s, d) => s + valor(d.allocatedAmountSet), 0);
    if (!produto) { semSku.push(trim(n.name) || '(linha sem nome)'); continue; }
    const preco = quantidade > 0 ? arred2((cheio * quantidade - desconto) / quantidade) : 0;
    itens.push({ produto, quantidade, preco, precoCheio: cheio, descricao: trim(n.name) });
  }
  return {
    itens,
    semSku,
    unidades: itens.reduce((s, i) => s + i.quantidade, 0),
    soma: arred2(itens.reduce((s, i) => s + arred2(i.preco * i.quantidade), 0)),
    maisDe100: !!li?.pageInfo?.hasNextPage
  };
}

// O preço unitário arredondado em centavos pode desviar até 1 centavo por unidade.
function conferirTotal({ soma, frete, total, unidades }) {
  const somado = arred2(num(soma) + num(frete));
  const folga = 0.01 * Math.max(num(unidades), 1) + 1e-9;
  if (Math.abs(somado - num(total)) <= folga) return null;
  return `itens + frete (R$ ${somado.toFixed(2)}) não batem com o total do pedido (R$ ${num(total).toFixed(2)})`;
}

const cepDiverge = (cepEntrega, cepCadastro) => {
  const a = soDig(cepEntrega);
  const b = soDig(cepCadastro);
  return !!a && !!b && a !== b;
};

// ---------------------------------------------------------------------------
// CADASTRO do cliente novo, no formato do bloco `cliente` do REST do Diego (o mesmo do
// PedidoVenda/incluir do CIOSP). Convenção do app: address1 = "Rua, Número",
// address2 = complemento, bairro = metafield gnatus.bairro do local da empresa (pessoa
// física não tem bairro na Shopify).
function telefone(bruto) {
  let d = soDig(bruto);
  if (d.startsWith('55') && d.length >= 12) d = d.slice(2);
  if (d.length < 10) return {};
  const ddd = d.slice(0, 2);
  const numero = d.slice(2);
  return numero.length === 9 && numero.startsWith('9')
    ? { ddd_celular: ddd, celular: numero }
    : { ddd, telefone: numero };
}

function montarCadastro(pedido, doc) {
  const empresa = pedido?.purchasingEntity?.company;
  const local = pedido?.purchasingEntity?.location;
  const c = pedido?.customer || {};
  const pj = !!empresa;
  const end = pj ? (local?.billingAddress || {}) : (c.defaultAddress || {});
  const nomePf = [trim(c.firstName), trim(c.lastName)].filter(Boolean).join(' ') || trim(c.displayName);
  const nome = pj ? trim(empresa.name) : nomePf;
  const fone = telefone(pj ? (end.phone || c.phone) : (c.phone || end.phone));

  const cliente = {
    cgc: soDig(doc),
    pessoa: pj ? 'J' : 'F',
    nome,
    nome_reduzido: pj ? (trim(empresa?.nomeFantasia?.value) || nome) : nome,
    email: trim(c.email),
    ddd: fone.ddd || '',
    telefone: fone.telefone || '',
    ddd_celular: fone.ddd_celular || '',
    celular: fone.celular || '',
    cep: soDig(end.zip),
    endereco: trim(end.address1),
    bairro: pj ? trim(local?.bairro?.value) : '',
    municipio: trim(end.city),
    uf: trim(end.zoneCode || end.provinceCode).toUpperCase(),
    complemento: trim(end.address2),
    ie: pj ? trim(local?.ie?.value) : '',
    suframa: pj ? trim(local?.suframa?.value) : '',
    cro: pj ? '' : trim(c?.cro?.value),
    cro_uf: pj ? '' : trim(c?.croUf?.value).toUpperCase()
  };
  const faltando = ['nome', 'cep', 'endereco', 'bairro', 'municipio', 'uf'].filter((k) => !cliente[k]);
  return { cliente, faltando };
}

module.exports = {
  extrairDocumento,
  lerPagamentoErp,
  motivoIgnorar,
  decidirDestino,
  estornado,
  motivoSituacao,
  itensDoPedido,
  conferirTotal,
  cepDiverge,
  montarCadastro,
  MOTIVOS: M
};
