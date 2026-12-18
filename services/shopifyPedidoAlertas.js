// services/shopifyPedidoAlertas.js — avisos por e-mail da fila de pedidos da Shopify.
//
// Antes, o alarme era só um contador na tela e ninguém era avisado. Estas situações
// mandam e-mail para SHOPIFY_PEDIDOS_ALERTA_EMAILS (lista separada por vírgula):
//   travado   -> na staging há 2 h ou mais sem Z6_NUM (a rotina ADVPL falha em silêncio)
//   parcial   -> só parte dos itens virou pedido no Protheus (depois das mesmas 2 h)
//   parado    -> bloqueado, aguardando_cadastro ou aprovado com erro no envio há 4 h
//                úteis (seg–sex, 08h–18h)
//   total     -> o pedido da B2C ficou com outro valor no Protheus
//   cancelado -> cancelado ou reembolsado na loja DEPOIS de ir ao ERP: alguém cancela ou
//                ajusta no Protheus
// E o ciclo que falha várias rodadas seguidas (avisarFalha, chamado pelo ciclo).
// Cada tipo é avisado uma vez por pedido (coluna alertas); "parado" rearma quando o
// status muda (shopifyPedidoFluxo.mudarStatus). Um e-mail só por rodada.
//
// Horário de Brasília = UTC−3 fixo (o Brasil não tem horário de verão desde 2019). A
// VPS roda em UTC: sem isso o expediente sairia 3 h adiantado.

const H = 3600000;
const OFFSET_BRASILIA = 3 * H;
const HORAS_ATE_TRAVADO = 2;
const HORAS_UTEIS_ATE_PARADO = 4;

const trim = (v) => String(v == null ? '' : v).trim();
const virgula = (n) => Number(n).toFixed(1).replace('.', ',');

function horasUteis(inicio, fim) {
  const a = new Date(inicio).getTime() - OFFSET_BRASILIA;
  const b = new Date(fim).getTime() - OFFSET_BRASILIA;
  if (!(b > a)) return 0;
  const d0 = new Date(a);
  let total = 0;
  for (let dia = Date.UTC(d0.getUTCFullYear(), d0.getUTCMonth(), d0.getUTCDate()); dia < b; dia += 24 * H) {
    const semana = new Date(dia).getUTCDay();
    if (semana === 0 || semana === 6) continue;
    const ini = Math.max(a, dia + 8 * H);
    const fimDia = Math.min(b, dia + 18 * H);
    if (fimDia > ini) total += fimDia - ini;
  }
  return Math.round((total / H) * 100) / 100;
}

const lerAlertas = (v) => {
  if (!v) return {};
  if (typeof v === 'string') { try { return JSON.parse(v) || {}; } catch { return {}; } }
  return v;
};

function selecionar(linhas, agora = new Date()) {
  const fora = [];
  for (const l of linhas || []) {
    const ja = lerAlertas(l.alertas);
    const loja = trim(l.loja);
    const numero = Number(l.order_number);
    const rotulo = `${loja.toUpperCase()} #${numero}`;
    const status = trim(l.status);

    if (status === 'enviado' && !trim(l.pedido_erp) && l.enviado_em && !ja.travado) {
      const horas = (new Date(agora).getTime() - new Date(l.enviado_em).getTime()) / H;
      if (horas >= HORAS_ATE_TRAVADO) {
        fora.push({ loja, numero, tipo: 'travado', texto: `${rotulo} — travado: na staging há ${virgula(horas)} h sem número do Protheus` });
      }
    }
    if (trim(l.erro).startsWith('PARCIAL:') && !ja.parcial) {
      fora.push({ loja, numero, tipo: 'parcial', texto: `${rotulo} — ${trim(l.erro)}` });
    }
    if (trim(l.erro).startsWith('TOTAL:') && !ja.total) {
      fora.push({ loja, numero, tipo: 'total', texto: `${rotulo} — ${trim(l.erro)}` });
    }
    const naoEnvia = status === 'aprovado' && trim(l.erro);
    if ((status === 'bloqueado' || status === 'aguardando_cadastro' || naoEnvia) && l.status_desde && !ja.parado) {
      const uteis = horasUteis(l.status_desde, agora);
      const porque = naoEnvia || trim(l.motivo);
      if (uteis >= HORAS_UTEIS_ATE_PARADO) {
        fora.push({ loja, numero, tipo: 'parado', texto: `${rotulo} — parado há ${virgula(uteis)} h úteis em ${status}${porque ? `: ${porque}` : ''}` });
      }
    }
    if (l.cancelado_loja_em && !ja.cancelado) {
      fora.push({ loja, numero, tipo: 'cancelado', texto: `${rotulo} — cancelado ou reembolsado na loja depois de ir ao ERP${trim(l.pedido_erp) ? ` (pedido ${trim(l.pedido_erp)})` : ''}: cancelar ou ajustar no Protheus` });
    }
  }
  return fora;
}

async function enviarPendentes({ Pg }, { emails = process.env.SHOPIFY_PEDIDOS_ALERTA_EMAILS, agora = new Date(), enviar } = {}) {
  const para = trim(emails);
  if (!para) return { enviados: 0, motivo: 'SHOPIFY_PEDIDOS_ALERTA_EMAILS vazio' };

  const linhas = await Pg.connectAndQuery(
    `SELECT loja, order_number, status, motivo, enviado_em, pedido_erp, erro, status_desde, cancelado_loja_em, alertas
       FROM tab_shopify_pedido
      WHERE (status = 'enviado' AND pedido_erp IS NULL)
         OR status IN ('bloqueado', 'aguardando_cadastro')
         OR (status = 'aprovado' AND erro IS NOT NULL)
         OR erro LIKE 'PARCIAL:%' OR erro LIKE 'TOTAL:%'
         OR cancelado_loja_em IS NOT NULL`, {});
  const alertas = selecionar(linhas, agora);
  if (!alertas.length) return { enviados: 0 };

  const mandar = enviar || require('./emailService').sendEmail;
  const texto = [
    'Pedidos das lojas Shopify que precisam de alguém:',
    '',
    ...alertas.map((a) => `- ${a.texto}`),
    '',
    'Fila: Intranet > Financeiro > Pedidos da loja (Shopify).'
  ].join('\n');
  await mandar({ to: para, subject: `[Intranet] Pedidos da loja Shopify: ${alertas.length} alerta(s)`, text: texto });

  const quando = new Date(agora).toISOString();
  for (const a of alertas) {
    await Pg.connectAndQuery(
      `UPDATE tab_shopify_pedido SET alertas = alertas || jsonb_build_object(@tipo::text, @quando::text)
        WHERE loja = @loja AND order_number = @n`,
      { tipo: a.tipo, quando, loja: a.loja, n: a.numero });
  }
  return { enviados: alertas.length };
}

// Integração parada: sem isto, uma credencial vencida ou um pedido que nem chega a ser
// registrado só apareceriam no log do servidor. Devolve se o aviso saiu.
async function avisarFalha({ loja, rodadas, erros }, { emails = process.env.SHOPIFY_PEDIDOS_ALERTA_EMAILS, enviar } = {}) {
  const para = trim(emails);
  if (!para) return false;
  const nome = trim(loja).toUpperCase();
  const texto = [
    `A integração de pedidos da loja ${nome} teve erro em ${rodadas} rodadas seguidas. Enquanto isso, pedidos podem não entrar na fila ou não chegar ao Protheus:`,
    '',
    ...erros.slice(0, 20).map((e) => `- ${e}`),
    '',
    'Este aviso sai uma vez; outro só depois que a integração voltar ao normal e falhar de novo.'
  ].join('\n');
  await (enviar || require('./emailService').sendEmail)({
    to: para, subject: `[Intranet] Integração de pedidos da loja ${nome} com erro`, text: texto });
  return true;
}

module.exports = { horasUteis, selecionar, enviarPendentes, avisarFalha, HORAS_UTEIS_ATE_PARADO };
