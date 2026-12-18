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

  const faixa = doGateway.find((t) => v >= t.min && v <= t.max);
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

module.exports = { resolver, ehBoleto, TABELA };
