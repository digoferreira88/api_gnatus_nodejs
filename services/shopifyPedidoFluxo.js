// services/shopifyPedidoFluxo.js — o ciclo do pedido da loja até virar pedido no ERP.
//
// Duas lojas (17/12/2026): B2B e B2C. Tudo aqui é por (loja, order_number): as duas
// numeram a partir do #1001.
//
//   loja -> registrar() -> ignorado (sem-integracao, cancelado, antes do corte)
//                       -> bloqueado (impedimento de dado; motivo na tela)
//                       -> aguardando_cadastro (B2C, cliente novo sem algum dado)
//                              reavaliarPendentes() relê a loja e a SA1 a cada ciclo
//                       -> aguardando_credito -> decidir() (perm 8006) -> aprovado
//                       -> recebido (pix/cartão do site não pago) -> reavaliar -> aprovado
//   aprovado -> enviarAprovados()
//      B2B: SZ6010 -> enviado -> conciliar() <- Z6_NUM -> confirmado
//      B2C: PedidoVenda/incluir -> confirmado na mesma chamada + tag erp-<número> na loja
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
const PedidoVenda = require('./shopifyPedidoVenda');
const Regras = require('./shopifyPedidoRegras');
const Api = require('./shopifyApi');

const trim = (v) => String(v == null ? '' : v).trim();
const reais = (v) => `R$ ${Number(v || 0).toFixed(2)}`;
const lerJson = (v) => (typeof v === 'string' ? JSON.parse(v) : (v || null));
const HORAS_ATE_TRAVADO = 2;
const REAVALIAVEIS = ['recebido', 'bloqueado', 'aguardando_cadastro'];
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

// Envio da B2C em aberto: ninguém sabe ainda se o pedido nasceu no Protheus.
const ENVIO_ABERTO = ['enviando', 'incerto'];
const emAberto = (linha) => ENVIO_ABERTO.includes(trim(linha.envio_resultado));
const SEM_ENVIO_ABERTO = `(envio_resultado IS NULL OR envio_resultado NOT IN ('enviando', 'incerto'))`;

// Porta de troca de status: status_desde só anda quando o status muda, e o alerta de
// "parado" é rearmado (vale para o estado novo). As trocas fora daqui (decidir, devolver e
// confirmarB2C) gravam outros dados junto.
//
// `de` = o status que a rodada leu. No reinício da API a instância antiga ainda roda quando a
// nova começa: a atrasada não pode desfazer o que a outra já fez (um confirmado voltar a
// ignorado, por exemplo).
async function mudarStatus(Pg, loja, n, novo, motivo, de = null) {
  await Pg.connectAndQuery(
    `UPDATE tab_shopify_pedido
        SET status_desde = CASE WHEN status = @st THEN status_desde ELSE NOW() END,
            alertas = CASE WHEN status = @st THEN alertas ELSE alertas - 'parado' END,
            status = @st, motivo = @mot, atualizado_em = NOW()
      WHERE loja = @loja AND order_number = @n${de ? ' AND status = @de' : ''}`,
    { st: novo, mot: motivo ? String(motivo).slice(0, 1000) : null, loja, n, ...(de ? { de } : {}) });
}

// Dados do pedido que podem mudar entre uma leitura e outra (cliente cadastrado,
// pagamento conferido, cadastro corrigido na loja).
async function gravarDados(Pg, loja, n, m, de = null) {
  await Pg.connectAndQuery(
    `UPDATE tab_shopify_pedido
        SET cnpj = @cnpj, cliente_erp = @cli, itens = @itens, valor = @valor, frete = @frete,
            cond_pag = @cond, forma_pag = @forma, tabela_preco = @tab, cadastro = @cad::jsonb,
            atualizado_em = NOW()
      WHERE loja = @loja AND order_number = @n${de ? ' AND status = @de' : ''}`,
    { cnpj: m.payload.cnpj, cli: m.payload.clienteErp, itens: m.payload.itens.length, valor: m.total,
      frete: m.frete, cond: m.payload.condPag, forma: m.payload.formaPag, tab: m.payload.tabelaPreco,
      cad: m.cadastro ? JSON.stringify(m.cadastro) : null, loja, n, ...(de ? { de } : {}) });
}

// ---------------------------------------------------------------------------
// A FOTO do que foi aprovado. Quem aprova libera ESTE pedido: se a loja mudar o total, a
// condição ou os itens depois, a aprovação não vale para o pedido novo.
const fotoDe = (m) => ({
  cnpj: trim(m.payload.cnpj), total: Number(m.total || 0), frete: Number(m.frete || 0),
  cond: trim(m.payload.condPag), forma: trim(m.payload.formaPag),
  itens: m.payload.itens.map((i) => [i.produto, i.quantidade, i.preco])
});

// O que mudou entre duas fotos, para a tela. Lista vazia = nada.
function diferencas(antes, depois) {
  const rotulos = { cnpj: 'documento', total: 'total', frete: 'frete', cond: 'condição de pagamento', forma: 'forma de pagamento', itens: 'itens' };
  return Object.keys(rotulos)
    .filter((k) => JSON.stringify(antes[k]) !== JSON.stringify(depois[k]))
    .map((k) => {
      if (k === 'total' || k === 'frete') return `${rotulos[k]} ${reais(antes[k])} → ${reais(depois[k])}`;
      if (k === 'itens' || k === 'cnpj') return rotulos[k];
      return `${rotulos[k]} ${antes[k] || '(vazia)'} → ${depois[k] || '(vazia)'}`;
    });
}

// Tira o pedido da fila de envio. A aprovação que ele tinha deixa de valer: some da linha
// (o log guarda) e, se voltar à análise, alguém decide de novo. Devolve false, sem mexer em
// nada, se outra rodada já mudou o pedido ou o está mandando ao Protheus.
async function devolver(Pg, loja, n, novo, motivo, origem) {
  const saiu = await Pg.connectAndQuery(
    `UPDATE tab_shopify_pedido
        SET status_desde = NOW(), alertas = alertas - 'parado', status = @st, motivo = @mot,
            decidido_por = NULL, decidido_em = NULL, decisao_motivo = NULL, credito_score = NULL,
            credito_resumo = NULL, aprovado_foto = NULL, simulado_em = NULL, erro = NULL, atualizado_em = NOW()
      WHERE loja = @loja AND order_number = @n AND status = 'aprovado' AND ${SEM_ENVIO_ABERTO}
      RETURNING order_number`, { st: novo, mot: motivo ? String(motivo).slice(0, 1000) : null, loja, n });
  if (!saiu.length) return false;
  await logar(Pg, loja, n, origem, novo, `não enviado: ${motivo}`);
  return true;
}

function descrever(p, loja, n) {
  const itens = p.itens.map((i) => `${i.produto} x${i.quantidade} @ ${i.preco}${i.tes ? ` TES ${i.tes}` : ''}`).join(', ');
  const id = loja === 'b2c' ? `id ${PedidoVenda.idExterno(n)}` : `Z6_IDPORTAL ${Staging.idStaging(n, loja)}`;
  return `${id} · doc ${p.cnpj} · cliente ${p.clienteErp || 'novo'} · cond ${p.condPag}/forma ${p.formaPag} · ` +
    `${loja === 'b2c' ? '' : `tabela "${p.tabelaPreco}" · `}frete ${p.frete} · ${itens}`;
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
    // Cancelado ou reembolsado na loja DEPOIS de ir ao ERP: o pedido existe no Protheus e
    // alguém precisa cancelar ou ajustar lá. O alerta sai em shopifyPedidoAlertas.
    const desfeito = pedido.cancelledAt ? 'cancelado na loja'
      : (Regras.estornado(pedido.displayFinancialStatus) ? Regras.motivoSituacao(pedido.displayFinancialStatus) : null);
    if (['enviado', 'confirmado'].includes(st) && desfeito && !existente.cancelado_loja_em) {
      await Pg.connectAndQuery(
        `UPDATE tab_shopify_pedido SET cancelado_loja_em = NOW(), atualizado_em = NOW()
          WHERE loja = @loja AND order_number = @n`, { loja, n });
      await logar(Pg, loja, n, origem, 'cancelado_na_loja',
        `${desfeito} depois de ir ao ERP${trim(existente.pedido_erp) ? ` (pedido ${trim(existente.pedido_erp)})` : ''}: cancelar ou ajustar no Protheus`);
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
        await mudarStatus(Pg, loja, n, novo, motivo, trim(l.status));
        if (motivo !== trim(l.motivo)) await logar(Pg, loja, n, origem, novo, motivo);
        if (expirou) resumo.mudaram++;
        continue;
      }
      const m = await Pedidos.montar({ Protheus }, pedido, { loja, corte });
      await gravarDados(Pg, loja, n, m, trim(l.status));
      if (m.destino.status !== trim(l.status) || (m.destino.motivo || null) !== (l.motivo || null)) {
        await mudarStatus(Pg, loja, n, m.destino.status, m.destino.motivo, trim(l.status));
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
// 2) DECIDIR — aprovação/reprovação (permissão 8006)
//
// Guarda o score do crédito no instante da decisão: o número muda com o tempo e,
// se alguém questionar a liberação meses depois, o que vale é o de hoje.
async function decidir({ Pg, Protheus }, loja, orderNumber, { aprovado, usuario, motivo, score, resumo, corte = null }) {
  const n = Number(orderNumber);
  const p = (await Pg.connectAndQuery(
    `SELECT status, cnpj, itens, valor, frete, cond_pag, forma_pag
       FROM tab_shopify_pedido WHERE loja = @loja AND order_number = @n`, { loja, n }))[0];
  if (!p) throw new Error(`pedido ${n} não está na fila`);
  if (trim(p.status) !== 'aguardando_credito') {
    throw new Error(`pedido ${n} está "${trim(p.status)}", não aguardando crédito`);
  }

  // Aprovar um pedido que não pode ser enviado cria beco sem saída. Revalida contra a
  // loja, ao vivo: ele pode ter sido cancelado ou alterado desde que entrou na fila.
  // Reprovar NUNCA é bloqueado: sempre se pode recusar uma venda.
  let foto = null;
  if (aprovado) {
    const pedidoLoja = await Pedidos.buscarPorNumero(loja, n);
    if (!pedidoLoja) throw new Error(`não dá para aprovar: pedido ${n} ${NAO_ENCONTRADO}`);
    const m = await Pedidos.montar({ Protheus }, pedidoLoja, { loja, corte });
    if (!m.pronto) {
      throw new Error(
        `não dá para aprovar: ${(m.impedimentos.length ? m.impedimentos : [m.destino.motivo]).join('; ')}. ` +
        'Corrija na origem (ou reprove) — aprovado assim, o pedido não chega ao ERP.');
    }
    // Quem aprova decidiu pelo que estava na tela. Se a loja mudou de lá para cá, a tela é
    // atualizada e a decisão é pedida de novo.
    foto = fotoDe(m);
    const naTela = { cnpj: trim(p.cnpj), total: Number(p.valor || 0), frete: Number(p.frete || 0),
      cond: trim(p.cond_pag), forma: trim(p.forma_pag), itens: Number(p.itens || 0) };
    const mudou = diferencas(naTela, { ...foto, itens: foto.itens.length });
    if (mudou.length) {
      await gravarDados(Pg, loja, n, m);
      await logar(Pg, loja, n, 'MANUAL', 'mudou_na_loja', mudou.join('; '));
      throw new Error(`o pedido mudou na loja (${mudou.join('; ')}). Os dados da fila foram atualizados: confira e decida de novo.`);
    }
  }

  // Condicional: se outra pessoa decidiu enquanto esta lia a loja, vale a primeira decisão.
  const novo = aprovado ? 'aprovado' : 'reprovado';
  const gravou = await Pg.connectAndQuery(
    `UPDATE tab_shopify_pedido
        SET status = @st, status_desde = NOW(), alertas = alertas - 'parado', motivo = @mot,
            decidido_por = @u, decidido_em = NOW(), decisao_motivo = @m,
            credito_score = @sc, credito_resumo = @r, aprovado_foto = @foto::jsonb,
            erro = NULL, atualizado_em = NOW()
      WHERE loja = @loja AND order_number = @n AND status = 'aguardando_credito'
      RETURNING order_number`,
    { st: novo, mot: (aprovado ? 'aprovado na análise' : (trim(motivo) || 'reprovado na análise')).slice(0, 1000),
      u: trim(usuario), m: trim(motivo) || null, sc: score ?? null, r: trim(resumo) || null,
      foto: foto ? JSON.stringify(foto) : null, loja, n });
  if (!gravou.length) throw new Error(`pedido ${n} já foi decidido por outra pessoa: atualize a tela`);

  await logar(Pg, loja, n, 'MANUAL', novo,
    `por ${usuario}${score != null ? ` · score ${score}` : ''}${motivo ? ` · ${motivo}` : ''}`);
  return { loja, orderNumber: n, status: novo };
}

// ---------------------------------------------------------------------------
// 3) ENVIAR — o que está aprovado vai para o Protheus.
//
// O pedido é relido na loja antes de gravar, porque o que foi aprovado pode ter mudado:
//   - impedimento de dado (produto bloqueado, loja fora do ar): fica aprovado, com o erro;
//   - aprovado pelo pagamento: só vai se o pagamento continuar confirmado;
//   - aprovado pelo Financeiro: só vai se for o mesmo pedido (foto); se mudou, volta à análise.
//
// Em SIMULAÇÃO: valida, registra no log o que seria gravado e marca simulado_em, uma vez por
// pedido. O status fica "aprovado" e nada é gravado no Protheus. Com `simularErp` (B2C) o
// Protheus também confere o pedido, com simular = true.

// B2C: o que fazer com a tentativa anterior (envio_em, envio_resultado).
//   enviando / incerto -> ninguém sabe se o pedido nasceu. Nada por 15 minutos, nem pelo botão
//                         (o Protheus pode estar gravando); depois, primeiro se procura lá,
//                         mesmo em simulação: um pedido que existe não pode sair da fila.
//   nao_criado         -> procurado e não existe: segue como se nunca tivesse sido enviado.
//   recusado           -> alguém precisa corrigir: o ciclo tenta de hora em hora, o botão já.
//   sem_licenca / sem_servico -> o ciclo seguinte tenta.
// Na simulação com o Protheus o resultado leva "simulacao_" na frente e só vale para ela. A
// incerta espera alguém clicar: cada repetição poderia deixar mais um registro gravado lá.
const MINUTOS_INCERTO = 15;
const MINUTOS_RECUSADO = 60;
function emEspera(linha, { simular, manual }) {
  if (!linha.envio_em) return false;
  const minutos = (Date.now() - new Date(linha.envio_em).getTime()) / 60000;
  if (emAberto(linha)) return minutos < MINUTOS_INCERTO;
  if (manual) return false;
  const resultado = trim(linha.envio_resultado);
  if (simular && resultado === 'simulacao_incerto') return true;
  return (resultado === 'recusado' || (simular && resultado === 'simulacao_recusado')) && minutos < MINUTOS_RECUSADO;
}
const resultadoDe = (r) => (r.resultado === 'recusado' && r.semServico ? 'sem_servico' : r.resultado);

// O pedido existe no Protheus. `esperado` = soma dos itens que a intranet mandou.
async function confirmarB2C(Pg, loja, linha, r, { esperado = null, origem }) {
  const n = Number(linha.order_number);
  const diverge = esperado != null && r.total != null && Math.abs(r.total - esperado) > 0.05;
  const erro = diverge
    ? `TOTAL: o pedido ${r.pedido} ficou com ${reais(r.total)} em itens no Protheus e o cliente pagou ${reais(esperado)}: conferir`
    : null;
  // Tudo num comando só: se o Postgres cair, a linha continua em aberto e a próxima rodada acha
  // o pedido no Protheus. Sem condição de status: ele existe lá, seja o que for que a fila diga.
  // O cadastro sai da fila, porque os dados pessoais agora estão na SA1.
  await Pg.connectAndQuery(
    `UPDATE tab_shopify_pedido
        SET status = 'confirmado', status_desde = NOW(), alertas = alertas - 'parado', motivo = @mot,
            pedido_erp = @p, cliente_erp = @cli, envio_resultado = @res, erro = @e, cadastro = NULL,
            enviado_em = NOW(), confirmado_em = NOW(), atualizado_em = NOW()
      WHERE loja = @loja AND order_number = @n`,
    { mot: `pedido ${r.pedido} no Protheus`, p: r.pedido, cli: trim(r.cliente?.codigo) || trim(linha.cliente_erp),
      res: r.resultado, e: erro, loja, n });
  await logar(Pg, loja, n, origem, 'confirmado', `pedido ${r.pedido} no Protheus` +
    (r.resultado === 'ja_existia' ? ' (já existia)' : '') +
    (r.cliente?.criado ? ` · cliente ${r.cliente.codigo}/${r.cliente.loja} cadastrado` : '') +
    (erro ? ` · ${erro}` : ''));
  await gravarTag(Pg, loja, n, linha.shopify_id, r.pedido, origem);
}

// As mensagens do CIOSP falam com quem clicou em "Tentar de novo"; aqui quem tenta é o ciclo.
function falhaDoErp(r, { simular = false } = {}) {
  let msg = r.mensagem || `o Protheus respondeu "${r.resultado}"`;
  if (r.resultado === 'incerto' && !r.pedido) {
    msg = r.causa + (simular ? '. Não se repete sozinha: conferir no Protheus se ficou algo gravado'
      : `: o pedido pode ter sido criado. A intranet confere lá depois de ${MINUTOS_INCERTO} minutos, antes de mandar de novo`);
  } else if (r.resultado === 'sem_licenca') msg = 'Protheus sem licença disponível: a próxima rodada tenta de novo';
  return Object.assign(new Error((simular ? 'simulação: ' : '') + msg), { semServico: r.semServico });
}

// Devolve false quando outra rodada já está mandando este pedido. O erro entra já na marca: se
// a API parar no meio da chamada, a linha fica visível na tela e no alerta.
async function enviarB2C({ Pg, Protheus }, loja, linha, m, origem) {
  const n = Number(linha.order_number);
  const esperado = m.payload.itens.reduce((s, i) => s + i.preco * i.quantidade, 0);
  const marcou = await Pg.connectAndQuery(
    `UPDATE tab_shopify_pedido
        SET envio_resultado = 'enviando', envio_em = NOW(), envio_total = @total, erro = @e, atualizado_em = NOW()
      WHERE loja = @loja AND order_number = @n AND status = 'aprovado'
        AND (envio_em IS NULL OR envio_resultado NOT IN ('enviando', 'incerto')
             OR envio_em < NOW() - INTERVAL '${MINUTOS_INCERTO} minutes')
      RETURNING order_number`,
    { total: esperado, e: `envio sem confirmação do Protheus: a intranet confere lá depois de ${MINUTOS_INCERTO} minutos, antes de mandar de novo`, loja, n });
  if (!marcou.length) return false;

  const r = await PedidoVenda.enviar({ Protheus }, m.payload, {});
  if (!['criado', 'ja_existia'].includes(r.resultado)) {
    await Pg.connectAndQuery(
      `UPDATE tab_shopify_pedido SET envio_resultado = @res, envio_em = NOW(), atualizado_em = NOW()
        WHERE loja = @loja AND order_number = @n`,
      { res: resultadoDe(r), loja, n });
    throw falhaDoErp(r);
  }
  await logar(Pg, loja, n, origem, 'enviado', `PedidoVenda/incluir: ${descrever(m.payload, loja, n)}`);
  await confirmarB2C(Pg, loja, { ...linha, cliente_erp: m.payload.clienteErp }, r, { esperado, origem });
  return true;
}

async function enviarB2B({ Pg, Protheus }, loja, n, m, origem) {
  const r = await Staging.enviar(Protheus, m.payload);
  // O status por último: se o Postgres cair no meio, o pedido continua aprovado e a
  // próxima rodada acha as linhas na staging, sem gravar de novo.
  await Pg.connectAndQuery(
    `UPDATE tab_shopify_pedido SET enviado_em = NOW(), linhas_enviadas = @linhas, erro = NULL, atualizado_em = NOW()
      WHERE loja = @loja AND order_number = @n`, { linhas: r.linhas, loja, n });
  await mudarStatus(Pg, loja, n, 'enviado', 'na staging, aguardando o número do Protheus');
  await logar(Pg, loja, n, origem, 'enviado',
    `${r.linhas} linha(s) na SZ6010${r.jaExistia ? ' (já existiam)' : ''}: ${descrever(m.payload, loja, n)}`);
}

async function enviarAprovados({ Pg, Protheus }, loja, { limite = 20, origem = 'CRON', simular = true, simularErp = false, manual = false, corte = null } = {}) {
  const b2c = loja === 'b2c';
  const aprovados = await Pg.connectAndQuery(
    `SELECT order_number, shopify_id, cnpj, cliente_erp, erro, aprovado_foto, simulado_em,
            envio_em, envio_resultado, envio_total
       FROM tab_shopify_pedido
      WHERE loja = @loja AND status = 'aprovado'
        ${simular ? "AND (simulado_em IS NULL OR envio_resultado IN ('enviando', 'incerto'))" : ''}
      ORDER BY atualizado_em LIMIT 500`, { loja });
  const fila = aprovados.filter((l) => !emEspera(l, { simular, manual })).slice(0, limite);

  const resumo = { enviados: 0, simulados: 0, ignorados: 0, devolvidos: 0, erros: 0, detalhes: [] };
  for (const linha of fila) {
    const n = Number(linha.order_number);
    try {
      // Antes de reler a loja: se a tentativa anterior criou o pedido, ele vale mesmo que o da
      // loja tenha mudado ou sido cancelado (aí o alerta de cancelado avisa).
      if (b2c && emAberto(linha)) {
        const achado = await PedidoVenda.procurar({ Protheus }, n, linha.cnpj);
        if (achado) {
          const esperado = linha.envio_total == null ? null : Number(linha.envio_total);
          await confirmarB2C(Pg, loja, linha, { ...achado, resultado: 'ja_existia' }, { esperado, origem });
          resumo.enviados++;
          continue;
        }
        await Pg.connectAndQuery(
          `UPDATE tab_shopify_pedido SET envio_resultado = 'nao_criado', erro = NULL, atualizado_em = NOW()
            WHERE loja = @loja AND order_number = @n AND status = 'aprovado'
              AND envio_resultado IN ('enviando', 'incerto') AND envio_em < NOW() - INTERVAL '${MINUTOS_INCERTO} minutes'`,
          { loja, n });
        if (simular && linha.simulado_em) continue;
      }

      const pedido = await Pedidos.buscarPorNumero(loja, n);
      if (!pedido) throw new Error(NAO_ENCONTRADO);
      const m = await Pedidos.montar({ Protheus }, pedido, { loja, corte });
      if (m.impedimentos.length) throw new Error(m.impedimentos.join('; '));

      const foto = lerJson(linha.aprovado_foto);
      const podeSeguir = foto ? ['aprovado', 'aguardando_credito'] : ['aprovado'];
      if (!podeSeguir.includes(m.destino.status)) {
        if (await devolver(Pg, loja, n, m.destino.status, m.destino.motivo, origem)) {
          resumo[m.destino.status === 'ignorado' ? 'ignorados' : 'devolvidos']++;
        }
        continue;
      }
      await gravarDados(Pg, loja, n, m, 'aprovado');
      const mudou = foto ? diferencas(foto, fotoDe(m)) : [];
      if (mudou.length) {
        const motivo = `mudou na loja depois da aprovação (${mudou.join('; ')}): analisar de novo`;
        if (await devolver(Pg, loja, n, 'aguardando_credito', motivo, origem)) resumo.devolvidos++;
        continue;
      }

      if (simular) {
        const noErp = b2c && simularErp ? await PedidoVenda.enviar({ Protheus }, m.payload, { simular: true }) : null;
        if (noErp && !['criado', 'ja_existia'].includes(noErp.resultado)) {
          await Pg.connectAndQuery(
            `UPDATE tab_shopify_pedido SET envio_resultado = @res, envio_em = NOW(), atualizado_em = NOW()
              WHERE loja = @loja AND order_number = @n AND status = 'aprovado' AND ${SEM_ENVIO_ABERTO}`,
            { res: `simulacao_${resultadoDe(noErp)}`, loja, n });
          throw falhaDoErp(noErp, { simular: true });
        }
        await Pg.connectAndQuery(
          `UPDATE tab_shopify_pedido SET simulado_em = NOW(), erro = NULL, atualizado_em = NOW()
            WHERE loja = @loja AND order_number = @n AND status = 'aprovado' AND ${SEM_ENVIO_ABERTO}`, { loja, n });
        await logar(Pg, loja, n, origem, 'simulado',
          `SIMULAÇÃO, nada gravado${noErp ? ' (o Protheus aceitou)' : ''}: ${descrever(m.payload, loja, n)}`);
        resumo.simulados++;
        continue;
      }

      if (!b2c) await enviarB2B({ Pg, Protheus }, loja, n, m, origem);
      else if (!await enviarB2C({ Pg, Protheus }, loja, linha, m, origem)) continue;
      resumo.enviados++;
    } catch (e) {
      await Pg.connectAndQuery(
        `UPDATE tab_shopify_pedido SET erro = @e, atualizado_em = NOW()
          WHERE loja = @loja AND order_number = @n AND status = 'aprovado'`,
        { e: e.message.slice(0, 1000), loja, n });
      if (e.message.slice(0, 1000) !== trim(linha.erro)) await logar(Pg, loja, n, origem, 'erro', e.message);
      resumo.erros++;
      resumo.detalhes.push(`${n}: ${e.message}`);
      if (e.semServico) break;                            // fora do ar para este, fora do ar para os outros
    }
  }
  return resumo;
}

// ---------------------------------------------------------------------------
// 4) CONCILIAR — B2B: lê o Z6_NUM que a rotina do ERP devolveu. B2C: já confirmou no envio;
// aqui só se tenta de novo a tag que falhou.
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

async function conciliarPedido({ Pg, Protheus }, loja, linha, origem, resumo) {
  const n = Number(linha.order_number);
  const r = await Staging.lerRetorno(Protheus, n, loja);
  const horas = linha.enviado_em ? (Date.now() - new Date(linha.enviado_em).getTime()) / 3600000 : 0;
  const enviadas = Number(linha.linhas_enviadas) || null;        // pedidos antigos não têm a contagem
  const inteiro = !enviadas || r.linhas === enviadas;

  if (r.completo && inteiro) {
    await Pg.connectAndQuery(
      `UPDATE tab_shopify_pedido SET pedido_erp = @p, confirmado_em = NOW(), erro = NULL, atualizado_em = NOW()
        WHERE loja = @loja AND order_number = @n`, { p: r.pedidoErp, loja, n });
    await mudarStatus(Pg, loja, n, 'confirmado', `pedido ${r.pedidoErp} no Protheus`);
    await logar(Pg, loja, n, origem, 'confirmado', `pedido ${r.pedidoErp} no Protheus`);
    resumo.confirmados++;
    return;
  }

  // Só parte das linhas numerada: a rotina pode estar no meio do pedido, então o aviso sai
  // depois do mesmo prazo do travado. Linha faltando ou sobrando não se resolve sozinha.
  if ((r.comNumero > 0 && !inteiro) || (r.parcial && horas >= HORAS_ATE_TRAVADO)) {
    const msg = inteiro
      ? `PARCIAL: ${r.comNumero} de ${r.linhas} itens viraram o pedido ${r.pedidoErp} — o resto ficou de fora`
      : `PARCIAL: foram enviadas ${enviadas} linha(s) e a SZ6010 tem ${r.linhas} (pedido ${r.pedidoErp}): conferir no Protheus`;
    await Pg.connectAndQuery(
      `UPDATE tab_shopify_pedido SET pedido_erp = @p, erro = @e, atualizado_em = NOW()
        WHERE loja = @loja AND order_number = @n`, { p: r.pedidoErp, e: msg, loja, n });
    if (msg !== trim(linha.erro)) await logar(Pg, loja, n, origem, 'erro', msg);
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

// Relê todos os enviados, inclusive o que entrou pela metade: o resto pode aparecer depois.
async function conciliar({ Pg, Protheus }, loja, { origem = 'CRON' } = {}) {
  const enviados = loja === 'b2c' ? [] : await Pg.connectAndQuery(
    `SELECT order_number, enviado_em, erro, linhas_enviadas FROM tab_shopify_pedido
      WHERE loja = @loja AND status = 'enviado'`, { loja });

  const resumo = { confirmados: 0, parciais: 0, travados: 0, aguardando: 0, tags: 0, erros: 0, detalhes: [] };
  for (const linha of enviados) {
    try {
      await conciliarPedido({ Pg, Protheus }, loja, linha, origem, resumo);
    } catch (e) {
      resumo.erros++;
      resumo.detalhes.push(`${Number(linha.order_number)}: ${e.message}`);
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
  registrar, reavaliarPendentes, decidir, enviarAprovados, conciliar,
  marcarErpNaLoja, panorama, HORAS_ATE_TRAVADO, REAVALIAVEIS
};
