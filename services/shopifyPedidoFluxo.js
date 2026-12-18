// services/shopifyPedidoFluxo.js — o ciclo do pedido da loja até virar pedido no ERP.
//
//   loja  ->  registrar()  ->  [com impedimento] bloqueado (precisa corrigir a origem)
//                             [boleto] aguardando_credito -> decidir() -> aprovado
//                           \  [pix/cartão] pago            ->              /
//                                                                          v
//                                                        enviar() -> SZ6010
//                                                                          v
//                                                     conciliar() <- Z6_NUM
//
// REGRAS (decisão do usuário, 01/10/2026):
//   BOLETO       -> toda venda passa por aprovação de quem tem a permissão 8006.
//                   Boleto não é pagamento, é promessa: a mercadoria sai antes do
//                   dinheiro entrar.
//   PIX / CARTÃO -> a Getnet liquida e o Shopify marca PAID. Segue sozinho.
//                   Medido: cartão vira `SALE/SUCCESS` + PAID; boleto fica
//                   `SALE/PENDING` e nunca vira PAID por conta própria.
//
// ⚠️ A rotina ADVPL que consome a SZ6010 leva de 15 a 40 minutos (medido no pedido
// #1089). "Travado" só depois de ~2h — alarme curto vira ruído.

const Pedidos = require('./shopifyPedidos');
const Staging = require('./protheusPedidoStaging');
const Pagamento = require('./shopifyPagamento');

const trim = (v) => String(v == null ? '' : v).trim();
const HORAS_ATE_TRAVADO = 2;

async function logar(Pg, orderNumber, origem, acao, detalhe) {
  try {
    await Pg.connectAndQuery(
      `INSERT INTO tab_shopify_pedido_log (order_number, origem, acao, detalhe)
       VALUES (@n, @o, @a, @d)`,
      { n: orderNumber, o: origem, a: acao, d: String(detalhe || '').slice(0, 1500) });
  } catch (e) { console.warn('[shopify-pedido] log:', e.message); }
}

// ---------------------------------------------------------------------------
// 1) REGISTRAR — o pedido entra na intranet e ganha um destino
//
// Idempotente pelo order_number: o webhook do Shopify pode repetir, e repetir não
// pode criar pedido duas vezes no ERP.
async function registrar({ Pg, Protheus }, pedidoShopify, origem = 'WEBHOOK') {
  const m = await Pedidos.montar({ Protheus }, pedidoShopify);
  const n = m.numero;

  const existente = (await Pg.connectAndQuery(
    `SELECT status, pedido_erp FROM tab_shopify_pedido WHERE order_number = @n`, { n }))[0];
  if (existente) {
    return { jaExistia: true, orderNumber: n, status: trim(existente.status), pedidoErp: trim(existente.pedido_erp) };
  }

  // Boleto espera decisão humana. Pix/cartão esperam só a confirmação do pagamento.
  const pago = trim(pedidoShopify.displayFinancialStatus).toUpperCase() === 'PAID';
  let status;
  if (m.impedimentos.length) {
    // Pedido com problema de DADO (cliente fora da SA1, forma de pagamento fora da
    // faixa, item sem SKU) não é "aprovado" — ele não tem como chegar ao ERP. Marcar
    // como aprovado o faria parecer liberado até alguém tentar enviar e falhar.
    // 'bloqueado' deixa o problema visível na fila, onde alguém pode corrigir a origem.
    status = 'bloqueado';
  } else if (m.exigeCredito) {
    status = 'aguardando_credito';             // boleto: espera a perm 8006
  } else if (pago) {
    status = 'aprovado';                        // liberado, aguardando envio
  } else {
    status = 'recebido';                        // pix/cartão ainda não liquidado
  }

  await Pg.connectAndQuery(
    `INSERT INTO tab_shopify_pedido
       (order_number, shopify_id, cnpj, cliente_erp, itens, valor, frete,
        cond_pag, forma_pag, tabela_preco, transportadora, status, erro)
     VALUES (@n, @sid, @cnpj, @cli, @itens, @valor, @frete,
             @cond, @forma, @tab, @transp, @st, @err)`,
    {
      n, sid: trim(pedidoShopify.id), cnpj: m.payload.cnpj, cli: m.payload.clienteErp,
      itens: m.payload.itens.length, valor: m.total, frete: m.frete,
      cond: m.payload.condPag, forma: m.payload.formaPag,
      tab: m.payload.tabelaPreco, transp: m.payload.transportadora,
      st: status,
      err: m.impedimentos.length ? m.impedimentos.join(' | ').slice(0, 1000) : null
    });

  await logar(Pg, n, origem, 'recebido',
    `${m.gateway} · R$ ${m.total.toFixed(2)} · ${status}` +
    (m.impedimentos.length ? ` · IMPEDIMENTOS: ${m.impedimentos.join('; ')}` : '') +
    (m.avisos.length ? ` · avisos: ${m.avisos.join('; ')}` : ''));

  return { jaExistia: false, orderNumber: n, status, exigeCredito: m.exigeCredito, impedimentos: m.impedimentos };
}

// ---------------------------------------------------------------------------
// 2) DECIDIR — aprovação/reprovação do boleto (permissão 8006)
//
// Guarda o score do crédito no instante da decisão: o número muda com o tempo e,
// se alguém questionar a liberação meses depois, o que vale é o de hoje.
async function decidir({ Pg, Protheus }, orderNumber, { aprovado, usuario, motivo, score, resumo }) {
  const p = (await Pg.connectAndQuery(
    `SELECT status FROM tab_shopify_pedido WHERE order_number = @n`, { n: orderNumber }))[0];
  if (!p) throw new Error(`pedido ${orderNumber} não está na fila`);
  if (trim(p.status) !== 'aguardando_credito') {
    throw new Error(`pedido ${orderNumber} está "${trim(p.status)}", não aguardando crédito`);
  }

  // Aprovar um pedido que não pode ser enviado cria beco sem saída: ele fica em
  // "aprovado", o envio falha na revalidação e ninguém entende por quê. Então
  // revalidamos ao aprovar — contra a loja, ao vivo, porque o pedido pode ter sido
  // cancelado ou alterado desde que entrou na fila.
  // Reprovar NUNCA é bloqueado: sempre se pode recusar uma venda.
  if (aprovado && Protheus) {
    const pedidoLoja = await Pedidos.buscarPorNumero(orderNumber);
    if (!pedidoLoja) throw new Error(`pedido ${orderNumber} não existe mais na loja`);
    const m = await Pedidos.montar({ Protheus }, pedidoLoja);
    if (!m.pronto) {
      throw new Error(
        `não dá para aprovar: ${m.impedimentos.join('; ')}. ` +
        `Corrija na origem (ou reprove) — aprovado assim, o pedido não chega ao ERP.`);
    }
  }

  const novo = aprovado ? 'aprovado' : 'reprovado';
  await Pg.connectAndQuery(
    `UPDATE tab_shopify_pedido
        SET status = @st, decidido_por = @u, decidido_em = NOW(), decisao_motivo = @m,
            credito_score = @sc, credito_resumo = @r, atualizado_em = NOW()
      WHERE order_number = @n`,
    { st: novo, u: trim(usuario), m: trim(motivo) || null, sc: score ?? null,
      r: trim(resumo) || null, n: orderNumber });

  await logar(Pg, orderNumber, 'MANUAL', novo,
    `por ${usuario}${score != null ? ` · score ${score}` : ''}${motivo ? ` · ${motivo}` : ''}`);
  return { orderNumber, status: novo };
}

// ---------------------------------------------------------------------------
// 3) ENVIAR — o que está aprovado vai para a staging do Protheus
async function enviarAprovados({ Pg, Protheus }, { limite = 20, origem = 'CRON' } = {}) {
  const fila = await Pg.connectAndQuery(
    `SELECT order_number FROM tab_shopify_pedido
      WHERE status = 'aprovado' ORDER BY recebido_em LIMIT @lim`, { lim: limite });

  const resumo = { enviados: 0, erros: 0, detalhes: [] };
  for (const linha of fila) {
    const n = Number(linha.order_number);
    try {
      // Relê o pedido na loja: ele pode ter sido cancelado desde a aprovação.
      const pedido = await Pedidos.buscarPorNumero(n);
      if (!pedido) throw new Error('pedido não existe mais na loja');
      const m = await Pedidos.montar({ Protheus }, pedido);
      if (!m.pronto) throw new Error(m.impedimentos.join('; '));

      const r = await Staging.enviar(Protheus, m.payload);
      await Pg.connectAndQuery(
        `UPDATE tab_shopify_pedido SET status = 'enviado', enviado_em = NOW(),
                erro = NULL, atualizado_em = NOW() WHERE order_number = @n`, { n });
      await logar(Pg, n, origem, 'enviado', `${r.linhas} linha(s) na SZ6010${r.jaExistia ? ' (já existiam)' : ''}`);
      resumo.enviados++;
    } catch (e) {
      await Pg.connectAndQuery(
        `UPDATE tab_shopify_pedido SET erro = @e, atualizado_em = NOW() WHERE order_number = @n`,
        { e: e.message.slice(0, 1000), n });
      await logar(Pg, n, origem, 'erro', e.message);
      resumo.erros++;
      resumo.detalhes.push(`${n}: ${e.message}`);
    }
  }
  return resumo;
}

// ---------------------------------------------------------------------------
// 4) CONCILIAR — lê o Z6_NUM que a rotina do ERP devolveu
//
// É aqui que a falha silenciosa da rotina é pega. No portal, 14 pedidos entraram
// PELA METADE (160 itens perdidos) contra 4 totalmente perdidos — o caso parcial é
// o dominante e o pior: o cliente recebe pedido incompleto e ninguém percebe.
async function conciliar({ Pg, Protheus }, { origem = 'CRON' } = {}) {
  const enviados = await Pg.connectAndQuery(
    `SELECT order_number, enviado_em FROM tab_shopify_pedido
      WHERE status = 'enviado' AND pedido_erp IS NULL`, {});

  const resumo = { confirmados: 0, parciais: 0, travados: 0, aguardando: 0 };
  for (const linha of enviados) {
    const n = Number(linha.order_number);
    const r = await Staging.lerRetorno(Protheus, n);
    const horas = linha.enviado_em ? (Date.now() - new Date(linha.enviado_em).getTime()) / 3600000 : 0;

    if (r.completo) {
      await Pg.connectAndQuery(
        `UPDATE tab_shopify_pedido SET status = 'confirmado', pedido_erp = @p,
                confirmado_em = NOW(), erro = NULL, atualizado_em = NOW()
          WHERE order_number = @n`, { p: r.pedidoErp, n });
      await logar(Pg, n, origem, 'confirmado', `pedido ${r.pedidoErp} no Protheus`);
      resumo.confirmados++;
    } else if (r.parcial) {
      // Não marca confirmado: parte do pedido NÃO virou documento.
      const msg = `PARCIAL: ${r.comNumero} de ${r.linhas} itens viraram o pedido ${r.pedidoErp} — o resto ficou de fora`;
      await Pg.connectAndQuery(
        `UPDATE tab_shopify_pedido SET pedido_erp = @p, erro = @e, atualizado_em = NOW()
          WHERE order_number = @n`, { p: r.pedidoErp, e: msg, n });
      await logar(Pg, n, origem, 'erro', msg);
      resumo.parciais++;
    } else if (horas >= HORAS_ATE_TRAVADO) {
      const msg = `sem retorno do ERP há ${horas.toFixed(1)}h (a rotina costuma levar 15-40 min)`;
      await Pg.connectAndQuery(
        `UPDATE tab_shopify_pedido SET erro = @e, atualizado_em = NOW() WHERE order_number = @n`,
        { e: msg, n });
      resumo.travados++;
    } else {
      resumo.aguardando++;
    }
  }
  return resumo;
}

// Panorama para a tela.
async function panorama({ Pg }) {
  const por = await Pg.connectAndQuery(
    `SELECT status, COUNT(*)::int n, COALESCE(SUM(valor), 0)::numeric valor
       FROM tab_shopify_pedido GROUP BY status`, {});
  const travados = (await Pg.connectAndQuery(
    `SELECT COUNT(*)::int n FROM tab_shopify_pedido
      WHERE status = 'enviado' AND pedido_erp IS NULL
        AND enviado_em < NOW() - INTERVAL '${HORAS_ATE_TRAVADO} hours'`, {}))[0];
  const parciais = (await Pg.connectAndQuery(
    `SELECT COUNT(*)::int n FROM tab_shopify_pedido WHERE erro LIKE 'PARCIAL:%'`, {}))[0];
  return {
    porStatus: por,
    travados: Number(travados?.n || 0),
    parciais: Number(parciais?.n || 0),
    horasAteTravado: HORAS_ATE_TRAVADO
  };
}

module.exports = { registrar, decidir, enviarAprovados, conciliar, panorama, HORAS_ATE_TRAVADO };
