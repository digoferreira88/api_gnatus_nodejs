// services/shopifyTes.js — TES de cada item da venda da loja B2C (venda normal, ao cliente
// final). PURO. Na B2B quem põe a TES é a rotina da SZ6010; no PedidoVenda/incluir ela vai
// pronta da intranet, item a item.
//
// Fonte: matriz do Fiscal (29/09/2026), conferida em 18/12/2026 com as vendas faturadas no ano
// dos produtos que a loja vende: nas 8.720 com TES 530 ou 531 a regra acerta 95% (a da rotina
// da SZ6010, só pelo IPI, acertaria 88%).
//
// Sem regra, devolve erro e o pedido para: TES errada é imposto errado.

const trim = (v) => String(v == null ? '' : v).trim();

// Sul e Sudeste sem o ES, como o Fiscal separa.
const SUL_SUDESTE = ['SP', 'MG', 'RJ', 'PR', 'SC', 'RS'];
const COMPUTADOR = '008027';

function tesDoItem(produto, { uf, contribuinte = false, suframa = '' } = {}) {
  const estado = trim(uf).toUpperCase();
  const descricao = trim(produto.descricao).toUpperCase();
  const tipo = trim(produto.tipo).toUpperCase();
  const origem = trim(produto.origem);
  const ok = (tes) => ({ tes, erro: null });
  const semRegra = (erro) => ({ tes: '', erro });

  if (!estado) return semRegra('UF do cliente vazia: sem ela não há TES');
  if (trim(suframa)) return semRegra('cliente com Suframa: TES da Zona Franca a definir com o Fiscal');
  if (tipo === 'SV') return semRegra(`serviço ${trim(produto.codigo)} sem TES definida para a loja`);

  if (/MOTOR DE IMPLANTE AVANTI/.test(descricao)) return ok('554');
  // A 624, dos outros estados, está bloqueada desde junho de 2026: o faturamento usa a 531.
  if (/^COMPRESSOR\b/.test(descricao)) return ok(SUL_SUDESTE.includes(estado) ? '625' : '531');
  if (/^NOBREAK\b/.test(descricao)) return ok(estado === 'SP' ? '534' : '598');
  if (/^AUTOCLAVE\b/.test(descricao) && tipo === 'MR') {
    if (estado === 'SP') return ok('581');
    return ok(SUL_SUDESTE.includes(estado) ? '583' : '582');
  }
  if (trim(produto.codigo) === COMPUTADOR && contribuinte && ['SP', 'MG', 'RJ'].includes(estado)) return ok('623');

  // 530 = produção própria e importados; 531 = revenda. Origem 1 é importação direta e 3 é
  // nacional com mais de 40% de conteúdo importado.
  const industrializado = Number(produto.ipi) > 0 || ['PA', 'PI'].includes(tipo) || ['1', '3'].includes(origem);
  return ok(industrializado ? '530' : '531');
}

module.exports = { tesDoItem };
