// Visão VENDAS da Carteira de Cobrança (?base=vendas) — regra única usada pelos
// cards, pelo gráfico mensal e pelo ranking de equipes.
//
//   Base  = pedidos EMITIDOS no período (C5_EMISSAO), a mesma conta do Relatório
//           de Vendas (vendas.relatorio-vendas.js): itens com IPI, mesmos CFOPs,
//           sem item bloqueado e sem RED (redigitação).
//   Títulos = saldo em aberto dos pedidos emitidos no período. Título sem pedido
//           (ou com pedido excluído) entra pela própria emissão — o mesmo critério
//           da Safra na Gerência. Sem RA/NCC, filial 01.
//   Inadimplente = vencido até hoje, como no card da visão Faturamento.

const trim = (v) => String(v == null ? '' : v).trim();
const toN = (v) => Number(v || 0);

// Mesma lista do Relatório de Vendas (test/cobrancaVendas.test.js confere).
const CFOPS = [
  '5105', '5106', '5116', '5117', '5119', '5405', '5933',
  '6105', '6106', '6107', '6108', '6110', '6116', '6117',
  '6119', '6122', '6123', '6404', '6933'
];

const ehVendas = (query) => trim(query && query.base).toLowerCase() === 'vendas';

// Data que classifica o título na visão Vendas (versão JS do DATA_SQL).
const dataPedidoOuTitulo = (emissaoPedido, emissaoTitulo) =>
  (trim(emissaoPedido).length === 8 ? trim(emissaoPedido) : trim(emissaoTitulo));
const DATA_SQL = `(CASE WHEN LEN(RTRIM(ped.C5_EMISSAO)) = 8 THEN ped.C5_EMISSAO ELSE se1.E1_EMISSAO END)`;

// Rótulo da BU igual ao do resto do módulo; a = pedido, b = SX5.
const buLabel = (a, b) => `COALESCE(NULLIF(RTRIM(${b}.X5_DESCRI), ''), RTRIM(${a}.C5_ZTIPO) + ' (Desconhecido)')`;
const joinBu = (a, b) => `
      LEFT JOIN SX5010 ${b} WITH (NOLOCK)
        ON ${b}.X5_FILIAL = '  ' AND ${b}.X5_TABELA = 'Z1'
       AND RTRIM(${b}.X5_CHAVE) = RTRIM(${a}.C5_ZTIPO) AND ${b}.D_E_L_E_T_ <> '*'`;

const SEM_FILTRO = { params: {}, vendaJoins: '', vendaWhere: '', inadJoins: '', inadWhere: '' };

// Total vendido no período. grupo: undefined | 'mes' | 'bu' -> [{ chave, total }]
async function vendas(Protheus, { ini, fim, grupo, fi = SEM_FILTRO }) {
  const expr = grupo === 'mes' ? 'LEFT(sc5.C5_EMISSAO, 6)' : (grupo === 'bu' ? buLabel('sc5', 'bu_ped') : null);
  const rows = await Protheus.connectAndQuery(`
    SELECT ${expr ? `${expr} chave,` : ''}
           SUM(CAST(sc6.C6_QTDVEN * ROUND(sc6.C6_PRCVEN * (1 + (sb1.B1_IPI / 100)), 2) AS DECIMAL(15,2))) total
      FROM SC5010 sc5 WITH (NOLOCK)
      INNER JOIN SC6010 sc6 WITH (NOLOCK)
        ON sc6.C6_FILIAL = sc5.C5_FILIAL AND sc6.C6_NUM = sc5.C5_NUM AND sc6.D_E_L_E_T_ <> '*'
      INNER JOIN SB1010 sb1 WITH (NOLOCK)
        ON sb1.B1_FILIAL = '' AND sb1.B1_COD = sc6.C6_PRODUTO AND sb1.D_E_L_E_T_ <> '*'
      INNER JOIN SA1010 sa1 WITH (NOLOCK)
        ON sa1.A1_COD = sc5.C5_CLIENTE AND sa1.A1_LOJA = sc5.C5_LOJACLI AND sa1.D_E_L_E_T_ <> '*'
      ${grupo === 'bu' ? joinBu('sc5', 'bu_ped') : ''}${fi.vendaJoins}
     WHERE sc5.D_E_L_E_T_ <> '*' AND sc5.C5_FILIAL = '01'
       AND sc5.C5_EMISSAO BETWEEN @ini AND @fim
       AND sc6.C6_CF IN (${CFOPS.map((c) => `'${c}'`).join(',')})
       AND sc6.C6_BLQ = ' '
       AND sc5.C5_ZTIPO <> 'RED'${fi.vendaWhere}
     ${expr ? `GROUP BY ${expr}` : ''}`, { ini, fim, ...fi.params });
  return rows.map((r) => ({ chave: trim(r.chave), total: toN(r.total) }));
}

// Títulos em aberto dos pedidos do período -> [{ chave, emAberto, inadimplente, qtInadimplente }]
async function titulos(Protheus, { ini, fim, grupo, fi = SEM_FILTRO, se1Extra = '' }) {
  const expr = grupo === 'mes' ? `LEFT(${DATA_SQL}, 6)` : (grupo === 'bu' ? buLabel('ped', 'bu_ped') : null);
  const VENCIDO = 'CONVERT(date, se1.E1_VENCREA, 112) <= CONVERT(date, GETDATE())';
  const rows = await Protheus.connectAndQuery(`
    SELECT ${expr ? `${expr} chave,` : ''}
           SUM(se1.E1_SALDO) em_aberto,
           SUM(CASE WHEN ${VENCIDO} THEN se1.E1_SALDO ELSE 0 END) inadimplente,
           SUM(CASE WHEN ${VENCIDO} THEN 1 ELSE 0 END) qt_inadimplente
      FROM SE1010 se1 WITH (NOLOCK)
      LEFT JOIN SC5010 ped WITH (NOLOCK)
        ON ped.C5_FILIAL = se1.E1_FILIAL AND ped.C5_NUM = se1.E1_PEDIDO AND ped.D_E_L_E_T_ <> '*'
      ${grupo === 'bu' ? joinBu('ped', 'bu_ped') : ''}${fi.inadJoins}
     WHERE se1.D_E_L_E_T_ <> '*' AND se1.E1_FILIAL = '01'
       AND se1.E1_SALDO > 0 AND ISDATE(se1.E1_VENCREA) = 1
       AND RTRIM(se1.E1_TIPO) NOT IN ('RA','NCC')
       AND ${DATA_SQL} BETWEEN @ini AND @fim${fi.inadWhere}${se1Extra}
     ${expr ? `GROUP BY ${expr}` : ''}`, { ini, fim, ...fi.params });
  return rows.map((r) => ({
    chave: trim(r.chave), emAberto: toN(r.em_aberto),
    inadimplente: toN(r.inadimplente), qtInadimplente: toN(r.qt_inadimplente)
  }));
}

module.exports = { CFOPS, ehVendas, dataPedidoOuTitulo, vendas, titulos };
