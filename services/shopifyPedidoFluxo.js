// services/shopifyPedidoFluxo.js — o ciclo do pedido da loja até virar pedido no ERP.
//
// Duas lojas (17/12/2026): B2B e B2C. Tudo aqui é por (loja, order_number): as duas
// numeram a partir do #1001.
//
//   loja -> registrar() -> ignorado (sem-integracao, cancelado, antes do corte)
//                       -> bloqueado (impedimento de dado; motivo na tela)
//                       -> aguardando_cadastro (B2C, cliente fora da SA1)
//                              cadastrarPendentes() -> REST do Diego ou cadastro à mão;
//                              reavaliarPendentes() vê o cliente na SA1 e o pedido anda
//                       -> aguardando_credito -> decidir() (perm 8006) -> aprovado
//                       -> recebido (pix/cartão do site não pago) -> reavaliar -> aprovado
//   aprovado -> enviarAprovados() -> SZ6010 -> enviado -> conciliar() <- Z6_NUM -> confirmado
//                                                         + tag erp-<número> na loja
//
// REGRAS (usuário, 01/10 e 17/12/2026):
//   BOLETO / FINANCIAMENTO -> sempre pela perm 8006. Boleto não é pagamento, é promessa.
//   PIX / CARTÃO do site   -> a Getnet liquida e o Shopify marca PAID. Segue sozinho.
//   PIX / CARTÃO manuais   -> pela perm 8006: o "pago" é um clique no painel da Shopify.
//
// ⚠️ A rotina ADVPL que consome a SZ6010 leva de 15 a 40 minutos (medido no pedido
// #1089). "Travado" só depois de ~2h — alarme curto vira ruído.

const Pedidos = require('./shopifyPedidos');
const Staging = require('./protheusPedidoStaging');
const ClienteRest = require('./protheusClienteRest');
const Api = require('./shopifyApi');

const trim = (v) => String(v == null ? '' : v).trim();
const HORAS_ATE_TRAVADO = 2;
const REAVALIAVEIS = ['recebido', 'bloqueado', 'aguardando_cadastro'];
const MAX_TENTATIVAS_CADASTRO = 3;
// Tag erp-<número> que falhou é tentada de novo só por alguns dias (escopo faltando no
// app da loja não pode virar uma chamada a cada ciclo para sempre).
const DIAS_RETENTAR_TAG = 3;
// Só o app da B2C tem write_orders; na B2B a chamada falharia sempre.
const LOJAS_COM_TAG = ['b2c'];
// O app só enxerga os últimos 60 dias de pedidos (escopo read_orders; ver mais exige
// read_all_orders). Por isso "não achei" nunca é lido como "não existe".
const DIAS_VISIVEIS = 60;
const NAO_ENCONTRADO = `não encontrado na loja: o Shopify só mostra ao app os últimos ${DIAS_VISIVEIS} dias; conferir o pedido no painel da loja`;

async function logar(Pg, loja, orderNumber, origem, acao, detalhe) {
  try {
    await Pg.connectAndQuery(
      `INSERT INTO tab_shopify_pedido_log (loja, order_number, origem, acao, detalhe)
       VALUES (@loja, @n, @o, @a, @d)`,
      { loja, n: orderNumber, o: origem, a: acao, d: String(detalhe || '').slice(0, 1500) });
  } catch (e) { console.warn('[shopify-pedido] log:', e.message); }
}

// Única porta de troca de status: status_desde só anda quando o status muda, e o
// alerta de "parado" é rearmado (vale para o estado novo).
async function mudarStatus(Pg, loja, n, novo, motivo) {
  await Pg.connectAndQuery(
    `UPDATE tab_shopify_pedido
        SET status_desde = CASE WHEN status = @st THEN status_desde ELSE NOW() END,
            alertas = CASE WHEN status = @st THEN alertas ELSE alertas - 'parado' END,
            status = @st, motivo = @mot, atualizado_em = NOW()
      WHERE loja = @loja AND order_number = @n`,
    { st: novo, mot: motivo ? String(motivo).slice(0, 1000) : null, loja, n });
}

// Dados do pedido que podem mudar entre uma leitura e outra (cliente cadastrado,
// pagamento conferido, cadastro corrigido na loja).
async function gravarDados(Pg, loja, n, m) {
  await Pg.connectAndQuery(
    `UPDATE tab_shopify_pedido
        SET cnpj = @cnpj, cliente_erp = @cli, itens = @itens, valor = @valor, frete = @frete,
            cond_pag = @cond, forma_pag = @forma, tabela_preco = @tab, cadastro = @cad::jsonb,
            atualizado_em = NOW()
      WHERE loja = @loja AND order_number = @n`,
    { cnpj: m.payload.cnpj, cli: m.payload.clienteErp, itens: m.payload.itens.length, valor: m.total,
      frete: m.frete, cond: m.payload.condPag, forma: m.payload.formaPag, tab: m.payload.tabelaPreco,
      cad: m.cadastro ? JSON.stringify(m.cadastro) : null, loja, n });
}

const completoOuBusca = async (loja, pedido) =>
  (pedido && pedido.lineItems ? pedido : Pedidos.buscarPorNumero(loja, Number(pedido.number)));

// ---------------------------------------------------------------------------
// 1) REGISTRAR — o pedido entra na intranet e ganha um destino
//
// Idempotente por (loja, order_number). Aceita o pedido leve da listagem: só lê o
// completo quando o pedido é novo.
async function registrar({ Pg, Protheus }, loja, pedido, { origem = 'CRON', corte = null } = {}) {
  const n = Number(pedido.number);
  const existente = (await Pg.connectAndQuery(
    `SELECT status, pedido_erp, cancelado_loja_em FROM tab_shopify_pedido
      WHERE loja = @loja AND order_number = @n`, { loja, n }))[0];

  if (existente) {
    const st = trim(existente.status);
    // Cancelado na loja DEPOIS de ir ao ERP: o pedido existe no Protheus e alguém
    // precisa cancelá-lo lá. O alerta sai em shopifyPedidoAlertas.
    if (['enviado', 'confirmado'].includes(st) && pedido.cancelledAt && !existente.cancelado_loja_em) {
      await Pg.connectAndQuery(
        `UPDATE tab_shopify_pedido SET cancelado_loja_em = NOW(), atualizado_em = NOW()
          WHERE loja = @loja AND order_number = @n`, { loja, n });
      await logar(Pg, loja, n, origem, 'cancelado_na_loja',
        `cancelado na loja depois de ir ao ERP${trim(existente.pedido_erp) ? ` (pedido ${trim(existente.pedido_erp)})` : ''}: cancelar no Protheus`);
    }
    return { jaExistia: true, loja, orderNumber: n, status: st, pedidoErp: trim(existente.pedido_erp) };
  }

  const completo = await completoOuBusca(loja, pedido);
  if (!completo) throw new Error(`pedido ${n} não encontrado na loja ${loja}`);
  const m = await Pedidos.montar({ Protheus }, completo, { loja, corte });

  await Pg.connectAndQuery(
    `INSERT INTO tab_shopify_pedido
       (loja, order_number, shopify_id, cnpj, cliente_erp, itens, valor, frete,
        cond_pag, forma_pag, tabela_preco, transportadora, status, motivo, cadastro)
     VALUES (@loja, @n, @sid, @cnpj, @cli, @itens, @valor, @frete,
             @cond, @forma, @tab, @transp, @st, @mot, @cad::jsonb)
     ON CONFLICT (loja, order_number) DO NOTHING`,
    {
      loja, n, sid: trim(completo.id), cnpj: m.payload.cnpj, cli: m.payload.clienteErp,
      itens: m.payload.itens.length, valor: m.total, frete: m.frete,
      cond: m.payload.condPag, forma: m.payload.formaPag,
      tab: m.payload.tabelaPreco, transp: m.payload.transportadora,
      st: m.destino.status, mot: m.destino.motivo ? String(m.destino.motivo).slice(0, 1000) : null,
      cad: m.cadastro ? JSON.stringify(m.cadastro) : null
    });

  await logar(Pg, loja, n, origem, 'recebido',
    `${m.gateway} · R$ ${Number(m.total || 0).toFixed(2)} · ${m.destino.status}` +
    (m.destino.motivo ? ` · ${m.destino.motivo}` : '') +
    (m.avisos.length ? ` · avisos: ${m.avisos.join('; ')}` : ''));

  return { jaExistia: false, loja, orderNumber: n, status: m.destino.status, motivo: m.destino.motivo };
}

// ---------------------------------------------------------------------------
// 1b) REAVALIAR — o que espera algo de fora (pagamento, cadastro, correção na origem)
// é relido na loja e no Protheus a cada ciclo.
async function reavaliarPendentes({ Pg, Protheus }, loja, { corte = null, origem = 'CRON', limite = 50 } = {}) {
  const linhas = await Pg.connectAndQuery(
    `SELECT order_number, status, motivo, EXTRACT(DAY FROM NOW() - recebido_em)::int dias
       FROM tab_shopify_pedido
      WHERE loja = @loja AND status IN ('recebido', 'bloqueado', 'aguardando_cadastro')
      ORDER BY atualizado_em LIMIT @lim`, { loja, lim: limite });

  const resumo = { reavaliados: 0, mudaram: 0, erros: 0 };
  for (const l of linhas) {
    const n = Number(l.order_number);
    try {
      const pedido = await Pedidos.buscarPorNumero(loja, n);
      resumo.reavaliados++;
      if (!pedido) {
        // Só sai da fila quem nunca foi pago e já passou da janela. O resto pode ter
        // dinheiro recebido: fica onde está, com o motivo à vista.
        const expirou = trim(l.status) === 'recebido' && Number(l.dias) >= DIAS_VISIVEIS;
        const novo = expirou ? 'ignorado' : trim(l.status);
        const motivo = expirou ? `sem pagamento há mais de ${DIAS_VISIVEIS} dias` : NAO_ENCONTRADO;
        await mudarStatus(Pg, loja, n, novo, motivo);
        if (motivo !== trim(l.motivo)) await logar(Pg, loja, n, origem, novo, motivo);
        if (expirou) resumo.mudaram++;
        continue;
      }
      const m = await Pedidos.montar({ Protheus }, pedido, { loja, corte });
      await gravarDados(Pg, loja, n, m);
      if (m.destino.status !== trim(l.status) || (m.destino.motivo || null) !== (l.motivo || null)) {
        await mudarStatus(Pg, loja, n, m.destino.status, m.destino.motivo);
        if (m.destino.status !== trim(l.status)) {
          await logar(Pg, loja, n, origem, m.destino.status, `${trim(l.status)} → ${m.destino.status}${m.destino.motivo ? ` · ${m.destino.motivo}` : ''}`);
          resumo.mudaram++;
        }
      }
    } catch (e) {
      resumo.erros++;
      // Vai para o fim da fila: um pedido com erro não pode segurar os outros.
      await Pg.connectAndQuery(
        `UPDATE tab_shopify_pedido SET atualizado_em = NOW() WHERE loja = @loja AND order_number = @n`, { loja, n });
      await logar(Pg, loja, n, origem, 'erro', `reavaliação: ${e.message}`);
    }
  }
  return resumo;
}

// ---------------------------------------------------------------------------
// 1c) CADASTRAR — cliente novo da B2C pelo REST do Diego (MATA030).
//
// Nunca muda o status: o pedido só anda quando a SA1 mostra o cliente, na próxima
// reavaliação. A resposta do REST não basta (pode criar com outro documento, ou a
// rotina pode cair depois de responder). Cada pedido tem MAX_TENTATIVAS_CADASTRO
// tentativas automáticas; o botão da tela zera o contador.
async function cadastrarPendentes({ Pg }, loja, { simular = true, origem = 'CRON', limite = 10, numero = null } = {}) {
  const resumo = { tentados: 0, ok: 0, rejeitados: 0, indisponivel: 0, detalhes: [] };
  if (loja !== 'b2c') return resumo;

  const linhas = numero != null
    ? await Pg.connectAndQuery(
      `SELECT order_number, cadastro FROM tab_shopify_pedido
        WHERE loja = @loja AND order_number = @n AND status = 'aguardando_cadastro' AND cadastro IS NOT NULL`,
      { loja, n: Number(numero) })
    : await Pg.connectAndQuery(
      `SELECT order_number, cadastro FROM tab_shopify_pedido
        WHERE loja = @loja AND status = 'aguardando_cadastro' AND cadastro IS NOT NULL
          AND cadastro_tentativas < @max
        ORDER BY recebido_em LIMIT @lim`,
      { loja, max: MAX_TENTATIVAS_CADASTRO, lim: limite });

  for (const l of linhas) {
    const n = Number(l.order_number);
    const cadastro = typeof l.cadastro === 'string' ? JSON.parse(l.cadastro) : l.cadastro;
    resumo.tentados++;
    const r = ClienteRest.interpretar(await ClienteRest.incluirCliente(ClienteRest.payload(cadastro, { simular })));
    const erro = r.resultado === 'OK' ? null : r.mensagem;
    await Pg.connectAndQuery(
      `UPDATE tab_shopify_pedido
          SET cadastro_tentativas = cadastro_tentativas + 1, cadastro_erro = @erro, atualizado_em = NOW()
        WHERE loja = @loja AND order_number = @n`, { erro, loja, n });
    if (r.resultado === 'OK') {
      resumo.ok++;
      await logar(Pg, loja, n, origem, simular ? 'cadastro_simulado' : 'cadastro',
        `${simular ? 'simulado: ' : ''}cliente ${r.codigo}/${r.loja} (${r.mensagem}); o pedido segue quando a SA1 mostrar o cliente`);
    } else {
      if (r.resultado === 'REJEITADO') resumo.rejeitados++; else resumo.indisponivel++;
      await logar(Pg, loja, n, origem, 'cadastro_erro', `${r.resultado}: ${r.mensagem}`);
    }
    resumo.detalhes.push({ numero: n, ...r });
  }
  return resumo;
}

// ---------------------------------------------------------------------------
// 2) DECIDIR — aprovação/reprovação (permissão 8006)
//
// Guarda o score do crédito no instante da decisão: o número muda com o tempo e,
// se alguém questionar a liberação meses depois, o que vale é o de hoje.
async function decidir({ Pg, Protheus }, loja, orderNumber, { aprovado, usuario, motivo, score, resumo, corte = null }) {
  const n = Number(orderNumber);
  const p = (await Pg.connectAndQuery(
    `SELECT status FROM tab_shopify_pedido WHERE loja = @loja AND order_number = @n`, { loja, n }))[0];
  if (!p) throw new Error(`pedido ${n} não está na fila`);
  if (trim(p.status) !== 'aguardando_credito') {
    throw new Error(`pedido ${n} está "${trim(p.status)}", não aguardando crédito`);
  }

  // Aprovar um pedido que não pode ser enviado cria beco sem saída. Revalida contra a
  // loja, ao vivo: ele pode ter sido cancelado ou alterado desde que entrou na fila.
  // Reprovar NUNCA é bloqueado: sempre se pode recusar uma venda.
  if (aprovado && Protheus) {
    const pedidoLoja = await Pedidos.buscarPorNumero(loja, n);
    if (!pedidoLoja) throw new Error(`não dá para aprovar: pedido ${n} ${NAO_ENCONTRADO}`);
    const m = await Pedidos.montar({ Protheus }, pedidoLoja, { loja, corte });
    if (!m.pronto) {
      throw new Error(
        `não dá para aprovar: ${(m.impedimentos.length ? m.impedimentos : [m.destino.motivo]).join('; ')}. ` +
        'Corrija na origem (ou reprove) — aprovado assim, o pedido não chega ao ERP.');
    }
  }

  const novo = aprovado ? 'aprovado' : 'reprovado';
  await mudarStatus(Pg, loja, n, novo, aprovado ? 'aprovado na análise' : (trim(motivo) || 'reprovado na análise'));
  await Pg.connectAndQuery(
    `UPDATE tab_shopify_pedido
        SET decidido_por = @u, decidido_em = NOW(), decisao_motivo = @m,
            credito_score = @sc, credito_resumo = @r, atualizado_em = NOW()
      WHERE loja = @loja AND order_number = @n`,
    { u: trim(usuario), m: trim(motivo) || null, sc: score ?? null, r: trim(resumo) || null, loja, n });

  await logar(Pg, loja, n, 'MANUAL', novo,
    `por ${usuario}${score != null ? ` · score ${score}` : ''}${motivo ? ` · ${motivo}` : ''}`);
  return { loja, orderNumber: n, status: novo };
}

// ---------------------------------------------------------------------------
// 3) ENVIAR — o que está aprovado vai para a staging do Protheus.
//
// Em SIMULAÇÃO: valida, registra no log o que seria gravado e marca simulado_em, uma
// vez por pedido. O status fica "aprovado" e nada vai à SZ6010.
async function enviarAprovados({ Pg, Protheus }, loja, { limite = 20, origem = 'CRON', simular = true, corte = null } = {}) {
  const fila = await Pg.connectAndQuery(
    `SELECT order_number, erro FROM tab_shopify_pedido
      WHERE loja = @loja AND status = 'aprovado' ${simular ? 'AND simulado_em IS NULL' : ''}
      ORDER BY atualizado_em LIMIT @lim`, { loja, lim: limite });

  const resumo = { enviados: 0, simulados: 0, ignorados: 0, erros: 0, detalhes: [] };
  for (const linha of fila) {
    const n = Number(linha.order_number);
    try {
      // Relê o pedido na loja: ele pode ter sido cancelado desde a aprovação.
      const pedido = await Pedidos.buscarPorNumero(loja, n);
      if (!pedido) throw new Error(NAO_ENCONTRADO);
      const m = await Pedidos.montar({ Protheus }, pedido, { loja, corte });
      if (m.destino.status === 'ignorado') {
        const motivo = m.destino.motivo;
        await mudarStatus(Pg, loja, n, 'ignorado', motivo);
        await logar(Pg, loja, n, origem, 'ignorado', `não enviado: ${motivo}`);
        resumo.ignorados++;
        continue;
      }
      if (!m.pronto) throw new Error((m.impedimentos.length ? m.impedimentos : [m.destino.motivo]).join('; '));

      if (simular) {
        const p = m.payload;
        await Pg.connectAndQuery(
          `UPDATE tab_shopify_pedido SET simulado_em = NOW(), erro = NULL, atualizado_em = NOW()
            WHERE loja = @loja AND order_number = @n`, { loja, n });
        await logar(Pg, loja, n, origem, 'simulado',
          `SIMULAÇÃO, nada gravado: Z6_IDPORTAL ${Staging.idStaging(n, loja)} · doc ${p.cnpj} · cliente ${p.clienteErp} · ` +
          `cond ${p.condPag}/forma ${p.formaPag} · tabela "${p.tabelaPreco}" · frete ${p.frete} · ` +
          p.itens.map((i) => `${i.produto} x${i.quantidade} @ ${i.preco}`).join(', '));
        resumo.simulados++;
        continue;
      }

      const r = await Staging.enviar(Protheus, m.payload);
      await mudarStatus(Pg, loja, n, 'enviado', 'na staging, aguardando o número do Protheus');
      await Pg.connectAndQuery(
        `UPDATE tab_shopify_pedido SET enviado_em = NOW(), erro = NULL, atualizado_em = NOW()
          WHERE loja = @loja AND order_number = @n`, { loja, n });
      await logar(Pg, loja, n, origem, 'enviado', `${r.linhas} linha(s) na SZ6010${r.jaExistia ? ' (já existiam)' : ''}`);
      resumo.enviados++;
    } catch (e) {
      await Pg.connectAndQuery(
        `UPDATE tab_shopify_pedido SET erro = @e, atualizado_em = NOW() WHERE loja = @loja AND order_number = @n`,
        { e: e.message.slice(0, 1000), loja, n });
      if (e.message.slice(0, 1000) !== trim(linha.erro)) await logar(Pg, loja, n, origem, 'erro', e.message);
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
// PELA METADE (160 itens perdidos) contra 4 totalmente perdidos.
async function marcarErpNaLoja(loja, shopifyId, pedidoErp) {
  const cli = Api.loja(loja);
  const d = await cli.gql(
    `mutation($id: ID!, $tags: [String!]!) { tagsAdd(id: $id, tags: $tags) { userErrors { field message } } }`,
    { id: shopifyId, tags: [`erp-${pedidoErp}`] });
  cli.checarUserErrors(d?.tagsAdd, 'tagsAdd');
}

async function gravarTag(Pg, loja, n, shopifyId, pedidoErp, origem) {
  if (!LOJAS_COM_TAG.includes(loja) || !trim(shopifyId) || !trim(pedidoErp)) return false;
  try {
    await marcarErpNaLoja(loja, trim(shopifyId), trim(pedidoErp));
    await Pg.connectAndQuery(
      `UPDATE tab_shopify_pedido SET tag_erp_em = NOW() WHERE loja = @loja AND order_number = @n`, { loja, n });
    return true;
  } catch (e) {
    await logar(Pg, loja, n, origem, 'erro', `tag erp-${trim(pedidoErp)} na loja: ${e.message}`);
    return false;
  }
}

async function conciliar({ Pg, Protheus }, loja, { origem = 'CRON' } = {}) {
  const enviados = await Pg.connectAndQuery(
    `SELECT order_number, shopify_id, enviado_em FROM tab_shopify_pedido
      WHERE loja = @loja AND status = 'enviado' AND pedido_erp IS NULL`, { loja });

  const resumo = { confirmados: 0, parciais: 0, travados: 0, aguardando: 0, tags: 0 };
  for (const linha of enviados) {
    const n = Number(linha.order_number);
    const r = await Staging.lerRetorno(Protheus, n, loja);
    const horas = linha.enviado_em ? (Date.now() - new Date(linha.enviado_em).getTime()) / 3600000 : 0;

    if (r.completo) {
      await mudarStatus(Pg, loja, n, 'confirmado', `pedido ${r.pedidoErp} no Protheus`);
      await Pg.connectAndQuery(
        `UPDATE tab_shopify_pedido SET pedido_erp = @p, confirmado_em = NOW(), erro = NULL, atualizado_em = NOW()
          WHERE loja = @loja AND order_number = @n`, { p: r.pedidoErp, loja, n });
      await logar(Pg, loja, n, origem, 'confirmado', `pedido ${r.pedidoErp} no Protheus`);
      resumo.confirmados++;
      if (await gravarTag(Pg, loja, n, linha.shopify_id, r.pedidoErp, origem)) resumo.tags++;
    } else if (r.parcial) {
      // Não marca confirmado: parte do pedido NÃO virou documento.
      const msg = `PARCIAL: ${r.comNumero} de ${r.linhas} itens viraram o pedido ${r.pedidoErp} — o resto ficou de fora`;
      await Pg.connectAndQuery(
        `UPDATE tab_shopify_pedido SET pedido_erp = @p, erro = @e, atualizado_em = NOW()
          WHERE loja = @loja AND order_number = @n`, { p: r.pedidoErp, e: msg, loja, n });
      await logar(Pg, loja, n, origem, 'erro', msg);
      resumo.parciais++;
    } else if (horas >= HORAS_ATE_TRAVADO) {
      const msg = `sem retorno do ERP há ${horas.toFixed(1)}h (a rotina costuma levar 15-40 min)`;
      await Pg.connectAndQuery(
        `UPDATE tab_shopify_pedido SET erro = @e, atualizado_em = NOW() WHERE loja = @loja AND order_number = @n`,
        { e: msg, loja, n });
      resumo.travados++;
    } else {
      resumo.aguardando++;
    }
  }

  if (!LOJAS_COM_TAG.includes(loja)) return resumo;

  // Tag que falhou numa rodada anterior.
  const semTag = await Pg.connectAndQuery(
    `SELECT order_number, shopify_id, pedido_erp FROM tab_shopify_pedido
      WHERE loja = @loja AND status = 'confirmado' AND tag_erp_em IS NULL AND pedido_erp IS NOT NULL
        AND confirmado_em > NOW() - INTERVAL '${DIAS_RETENTAR_TAG} days'
      ORDER BY confirmado_em LIMIT 20`, { loja });
  for (const l of semTag) {
    if (await gravarTag(Pg, loja, Number(l.order_number), l.shopify_id, l.pedido_erp, origem)) resumo.tags++;
  }
  return resumo;
}

// Panorama para a tela. Sem loja = as duas.
async function panorama({ Pg }, loja = null) {
  const p = { loja: loja || null };
  const filtro = '(@loja::text IS NULL OR loja = @loja)';
  const por = await Pg.connectAndQuery(
    `SELECT loja, status, COUNT(*)::int n, COALESCE(SUM(valor), 0)::numeric valor
       FROM tab_shopify_pedido WHERE ${filtro} GROUP BY loja, status`, p);
  const travados = (await Pg.connectAndQuery(
    `SELECT COUNT(*)::int n FROM tab_shopify_pedido
      WHERE ${filtro} AND status = 'enviado' AND pedido_erp IS NULL
        AND enviado_em < NOW() - INTERVAL '${HORAS_ATE_TRAVADO} hours'`, p))[0];
  const parciais = (await Pg.connectAndQuery(
    `SELECT COUNT(*)::int n FROM tab_shopify_pedido WHERE ${filtro} AND erro LIKE 'PARCIAL:%'`, p))[0];
  const canceladosLoja = (await Pg.connectAndQuery(
    `SELECT COUNT(*)::int n FROM tab_shopify_pedido WHERE ${filtro} AND cancelado_loja_em IS NOT NULL`, p))[0];
  return {
    porStatus: por,
    travados: Number(travados?.n || 0),
    parciais: Number(parciais?.n || 0),
    canceladosNaLoja: Number(canceladosLoja?.n || 0),
    horasAteTravado: HORAS_ATE_TRAVADO
  };
}

module.exports = {
  registrar, reavaliarPendentes, cadastrarPendentes, decidir, enviarAprovados, conciliar,
  marcarErpNaLoja, panorama, HORAS_ATE_TRAVADO, REAVALIAVEIS, MAX_TENTATIVAS_CADASTRO
};
