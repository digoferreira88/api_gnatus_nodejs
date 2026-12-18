// services/protheusClienteRest.js — chamada ao REST custom do Diego que cadastra o
// cliente no Protheus pela rotina padrão (MATA030 por ExecAuto). Usado pela integração da
// loja Shopify B2C: o comprador quase sempre é novo e a rotina da SZ6010 não cadastra.
//
// Endpoint: POST {PROTHEUS_API_URL}{PROTHEUS_API_PATH_CLIENTE || '/Cliente/incluir'}
// Auth:     Basic (PROTHEUS_API_USER / PROTHEUS_API_PASS — as mesmas do PedidoVenda)
// Contrato: o bloco `cliente` do PedidoVenda/incluir do CIOSP; resposta
//           200 { status: CRIADO | JA_EXISTIA, cliente: { codigo, loja } } ou
//           422 { status: REJEITADO, inconsistencias: [{ campo, mensagem }] }.
//           Pedido ao Diego em 17/12/2026 (handoff rest-cliente-shopify-b2c).
//
// ESCRITA NO ERP. Só liga com SHOPIFY_B2C_CADASTRO_ATIVO=1 (shopifyPedidoCiclo). É
// idempotente pelo CGC do lado do Protheus (JA_EXISTIA). Mesmo com CRIADO, o pedido só
// anda quando a SA1 mostra o cliente: a resposta não basta.

const { postarRest } = require('./protheusPedidoVenda');

const trim = (v) => String(v == null ? '' : v).trim();

async function incluirCliente(payload, opts = {}) {
  return postarRest({
    pathPadrao: '/Cliente/incluir', envPath: 'PROTHEUS_API_PATH_CLIENTE',
    timeoutEnv: 'PROTHEUS_CLIENTE_TIMEOUT_MS', timeoutPadrao: 60000
  }, payload, opts);
}

const resultado = (r, codigo, loja, mensagem) => ({ resultado: r, codigo: trim(codigo), loja: trim(loja), mensagem });

function interpretar(resp, { simular = false } = {}) {
  const corpo = resp && resp.corpo;
  const http = Number(resp && resp.http) || 0;
  if (resp && resp.erro) return resultado('INDISPONIVEL', '', '', `REST de cliente indisponível (${resp.erro})`);
  if (http === 404) return resultado('INDISPONIVEL', '', '', 'REST de cliente não encontrado (404)');
  const status = trim(corpo && corpo.status).toUpperCase();
  if (http === 200 && (status === 'CRIADO' || status === 'JA_EXISTIA')) {
    const c = (corpo && corpo.cliente) || {};
    // Simulando, nada é criado: não há código para devolver.
    if (!trim(c.codigo) && simular) return resultado('OK', '', '', status);
    if (!trim(c.codigo)) return resultado('INDISPONIVEL', '', '', `REST respondeu ${status} sem o código do cliente`);
    return resultado('OK', c.codigo, c.loja, status);
  }
  if (http === 422 || status === 'REJEITADO') {
    const lista = (corpo && corpo.inconsistencias) || [];
    const msg = lista.map((i) => [trim(i.campo), trim(i.mensagem)].filter(Boolean).join(': ')).join('; ');
    return resultado('REJEITADO', '', '', msg || 'recusado pelo Protheus, sem detalhe');
  }
  return resultado('INDISPONIVEL', '', '', `REST de cliente respondeu HTTP ${http}`);
}

function payload(cadastro, { simular }) {
  return { filial: '01', simular: !!simular, origem: 'SHOPIFY_B2C', usuario: 'intranet', cliente: (cadastro && cadastro.cliente) || {} };
}

module.exports = { incluirCliente, interpretar, payload };
