// services/shopifyPagamento.js — de-para de forma de pagamento da loja -> Protheus.
//
// Tabela oficial passada pelo usuário em 30/09/2026 (a mesma mapeada para o iPaaS).
//
// ⚠️ A condição NÃO sai só do nome do gateway: depende da FAIXA DE VALOR do pedido.
// "Boleto 5x" só vale de R$ 2.500 a R$ 4.000; um pedido de R$ 523 pago com esse
// gateway é uma inconsistência do checkout, não um pedido de 5 parcelas. Por isso
// `resolver()` devolve um aviso em vez de escolher sozinho — mandar a condição errada
// gera título com vencimento errado, e isso só aparece semanas depois.
//
// TIPO ERP -> Z6_FORMAPG: 2 = Pix/à vista · 3 = cartão de crédito · 4 = boleto.
// Confere com os valores que a SZ6010 já recebe do portal (2, 3 e 4).

const TABELA = [
  // descricao            min      max          desconto  parcelas  cond   forma
  { gateway: 'Getnet Pix',           min: 300,  max: 999999999, desconto: 5, parcelas: 1, cond: '000', forma: '2' },
  { gateway: 'Boleto 1x',            min: 300,  max: 599,       desconto: 0, parcelas: 1, cond: '400', forma: '4' },
  { gateway: 'Boleto 2x',            min: 600,  max: 899,       desconto: 0, parcelas: 2, cond: '401', forma: '4' },
  { gateway: 'Boleto 3x',            min: 900,  max: 1199,      desconto: 0, parcelas: 3, cond: '402', forma: '4' },
  { gateway: 'Boleto 4x',            min: 1200, max: 2499,      desconto: 0, parcelas: 4, cond: '403', forma: '4' },
  { gateway: 'Boleto 5x',            min: 2500, max: 4000,      desconto: 0, parcelas: 5, cond: '404', forma: '4' },
  { gateway: 'Credit Credit Getnet', min: 250,  max: 599,       desconto: 0, parcelas: 1, cond: '400', forma: '3' },
  { gateway: 'Credit Credit Getnet', min: 600,  max: 899,       desconto: 0, parcelas: 2, cond: '401', forma: '3' },
  { gateway: 'Credit Credit Getnet', min: 900,  max: 1199,      desconto: 0, parcelas: 3, cond: '402', forma: '3' },
  { gateway: 'Credit Credit Getnet', min: 1200, max: 2499,      desconto: 0, parcelas: 4, cond: '403', forma: '3' },
  { gateway: 'Credit Credit Getnet', min: 2500, max: 3999,      desconto: 0, parcelas: 5, cond: '404', forma: '3' },
  { gateway: 'Credit Credit Getnet', min: 4000, max: 5999,      desconto: 0, parcelas: 6, cond: '405', forma: '3' },
  { gateway: 'Credit Credit Getnet', min: 6000, max: 7999,      desconto: 0, parcelas: 7, cond: '406', forma: '3' },
  { gateway: 'Credit Credit Getnet', min: 8000, max: 999999999, desconto: 0, parcelas: 8, cond: '407', forma: '3' }
];

const norm = (v) => String(v == null ? '' : v).trim().toLowerCase();

// Boleto exige análise de crédito por um administrador antes de virar pedido no ERP.
// Pix e cartão têm callback da Getnet — confirmado o pagamento, seguem sozinhos.
const ehBoleto = (gateway) => /boleto/i.test(String(gateway || ''));

function resolver(gateway, valor) {
  const g = norm(gateway);
  const v = Number(valor) || 0;
  const doGateway = TABELA.filter((t) => norm(t.gateway) === g);

  if (!doGateway.length) {
    return { ok: false, motivo: `forma de pagamento "${gateway}" não está no de-para` };
  }

  // As faixas são em reais inteiros (600–899): R$ 899,90 é da faixa de 899.
  const reais = Math.floor(v);
  const faixa = doGateway.find((t) => reais >= t.min && reais <= t.max);
  if (faixa) {
    return {
      ok: true, cond: faixa.cond, forma: faixa.forma,
      parcelas: faixa.parcelas, desconto: faixa.desconto,
      exigeCredito: ehBoleto(gateway)
    };
  }

  // Gateway conhecido, valor fora da faixa dele. NÃO escolhemos a condição — seria
  // adivinhar o vencimento do título do cliente.
  const faixas = doGateway.map((t) => `${t.min}–${t.max}`).join(', ');
  return {
    ok: false,
    motivo: `pedido de R$ ${v.toFixed(2)} pago com "${gateway}", mas esse gateway vale para ${faixas}. ` +
            `O checkout ofereceu uma forma fora da faixa — conferir antes de mandar ao ERP.`,
    exigeCredito: ehBoleto(gateway)
  };
}

// ---------------------------------------------------------------------------
// PEDIDO DO APP Força de Vendas: a forma vem estruturada no atributo _pagamento_erp
// (tipo, origem, parcelas, valor e juros de cada parte), não do gateway, que é "manual".
//
// O número de parcelas vem explícito, então não há faixa de valor. As condições são as
// mesmas da tabela de 30/09 (400 = 1x, 401 = 2x … 407 = 8x; 000 = à vista), só para o
// que ela já cobre: Pix à vista, cartão até 8x, boleto até 5x. Financiamento, boleto
// acima de 5x, pagamento em partes e juros do cliente ficam sem de-para até o
// Financeiro responder (Q2 do desenho): o pedido para com o motivo, não adivinhamos.
//
// Pix: 000 na B2B, como sempre foi. Na B2C, 001 (também à vista): a 000 dá 5% de desconto no
// Protheus (E4_ZPDESC), e o preço que o cliente pagou já veio com o desconto da loja.
const TABELA_APP = [
  { tipo: 'pix', de: 1, ate: 1, forma: '2', cond: (n, loja) => (loja === 'b2c' ? '001' : '000') },
  { tipo: 'cartao', de: 1, ate: 8, forma: '3', cond: (n) => String(399 + n) },
  { tipo: 'boleto', de: 1, ate: 5, forma: '4', cond: (n) => String(399 + n) }
];

function resolverApp(pagamentoErp, loja = 'b2b') {
  const partes = (pagamentoErp && pagamentoErp.partes) || [];
  const exigeCredito = partes.some((p) => p.tipo === 'boleto' || p.tipo === 'financiamento' || p.origem !== 'site');
  if (partes.length !== 1) {
    return { ok: false, exigeCredito, motivo: `pagamento em ${partes.length} partes: o pedido do ERP aceita uma condição só (Q2, Financeiro)` };
  }
  const p = partes[0];
  if (Number(p.juros) > 0) {
    return { ok: false, exigeCredito, motivo: 'pagamento com juros do cliente sem regra no ERP (Q2, Financeiro)' };
  }
  const n = Number(p.parcelas) || 1;
  const linha = TABELA_APP.find((t) => t.tipo === p.tipo && n >= t.de && n <= t.ate);
  if (!linha) {
    return { ok: false, exigeCredito, motivo: `forma "${p.nome || p.tipo}" em ${n}x sem de-para no ERP (Q2, Financeiro)` };
  }
  return { ok: true, cond: linha.cond(n, loja), forma: linha.forma, parcelas: n, desconto: 0, exigeCredito };
}

module.exports = { resolver, resolverApp, ehBoleto, TABELA, TABELA_APP };
