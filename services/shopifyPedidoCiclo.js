// Ciclo do fluxo de pedidos de uma loja Shopify → Protheus.
//
// Uma rodada: lê os pedidos alterados nos últimos dias → registra os novos → reavalia os
// pendentes → envia os aprovados (B2B: staging SZ6010; B2C: PedidoVenda/incluir, que já
// devolve o número) → confere a SZ6010 → manda os alertas.
//
// Cada etapa é isolada: a que falha vai para `erros` e as outras seguem. Com a loja fora
// do ar, reavaliar e enviar são puladas (dariam o mesmo erro em cada pedido). Três rodadas
// do agendador seguidas com erro mandam um e-mail; outro só depois de voltar ao normal.
//
// Chaves do .env por loja (b2b = SHOPIFY_PEDIDOS_*, b2c = SHOPIFY_B2C_PEDIDOS_*):
//   *_ATIVO=1     liga a rodada do agendador (padrão: desligado)
//   *_SIMULAR=0   grava de verdade no Protheus (padrão: só simula)
//   *_CORTE=N     primeiro pedido a integrar; sem ele a loja não roda
//   SHOPIFY_B2C_PEDIDOS_SIMULAR_ERP=1  na simulação, o Protheus também confere o pedido
//                 (PedidoVenda/incluir com simular = true, que não grava)
//   SHOPIFY_B2C_TIPO_GNATUS, _VENDEDOR, _TRANSPORTADORA  iguais em todo pedido da B2C; sem
//                 eles os pedidos ficam bloqueados (shopifyPedidoVenda.js)
//   SHOPIFY_PEDIDOS_ALERTA_EMAILS  destinatários dos alertas (vírgula)
//
// A rodada manual (botão da tela) roda mesmo com a loja desligada, mas aí só simula.

const Api = require('./shopifyApi');
const Pedidos = require('./shopifyPedidos');
const Fluxo = require('./shopifyPedidoFluxo');
const Alertas = require('./shopifyPedidoAlertas');

const PREFIXO = { b2b: 'SHOPIFY_PEDIDOS_', b2c: 'SHOPIFY_B2C_PEDIDOS_' };

function config(loja, env = process.env) {
  const p = PREFIXO[loja];
  if (!p) throw new Error(`loja desconhecida: ${loja}`);
  const corte = Number.parseInt(env[p + 'CORTE'], 10);
  return {
    ativo: env[p + 'ATIVO'] === '1',
    simular: env[p + 'SIMULAR'] !== '0',
    corte: Number.isInteger(corte) && corte > 0 ? corte : null,
    simularErp: loja === 'b2c' && env.SHOPIFY_B2C_PEDIDOS_SIMULAR_ERP === '1',
  };
}

// Janela de leitura: do último pedido registrado até hoje, com folga. Depois de uma parada
// longa (férias, VPS fora) nada fica para trás. 60 dias é o máximo que a loja mostra.
const DIAS_MINIMO = 7;
const DIAS_MAXIMO = 60;
async function diasDeLeitura(Pg, loja) {
  const ultimo = (await Pg.connectAndQuery(
    `SELECT MAX(recebido_em) ultimo FROM tab_shopify_pedido WHERE loja = @loja`, { loja }))[0]?.ultimo;
  if (!ultimo) return DIAS_MAXIMO;
  const parado = Math.floor((Date.now() - new Date(ultimo).getTime()) / 86400000) + 1;
  return Math.min(Math.max(parado, DIAS_MINIMO), DIAS_MAXIMO);
}

const RODADAS_ATE_AVISAR = 3;
const falhas = {};
async function acompanharFalhas(loja, erros, emails) {
  if (!erros.length) { delete falhas[loja]; return; }
  const f = falhas[loja] || (falhas[loja] = { seguidas: 0, avisado: false });
  f.seguidas++;
  if (f.avisado || f.seguidas < RODADAS_ATE_AVISAR) return;
  try {
    f.avisado = await Alertas.avisarFalha({ loja, rodadas: f.seguidas, erros }, { emails });
  } catch (e) { console.error(`[shopify-pedidos] aviso de falha da ${loja}:`, e.message); }
}

const rodando = {};

async function rodar(services, loja, { origem = 'CRON', manual = false, env = process.env } = {}) {
  const cfg = config(loja, env);
  if (!Api.loja(loja).configurado()) return { loja, pulado: 'loja sem credencial no .env' };
  if (!cfg.ativo && !manual) return { loja, pulado: 'desligado' };
  if (!cfg.corte) return { loja, pulado: `defina ${PREFIXO[loja]}CORTE: o primeiro pedido a integrar` };
  if (rodando[loja]) return { loja, pulado: 'ciclo já em andamento' };

  rodando[loja] = true;
  try {
    const simular = cfg.ativo ? cfg.simular : true;
    const { Pg } = services;
    const opc = { origem, corte: cfg.corte };

    const novos = [];
    const erros = [];
    const etapa = async (nome, fazer) => {
      try { return await fazer(); } catch (e) { erros.push(`${nome}: ${e.message}`); return null; }
    };

    const lista = await etapa('ler a loja', async () =>
      Pedidos.listarDesde(loja, { dias: await diasDeLeitura(Pg, loja) }));
    const lidos = lista ? lista.pedidos : [];
    if (lista?.truncado) erros.push(`ler a loja: lista cortada em ${lidos.length} pedidos: há mais pedidos do que o ciclo lê`);
    for (const p of lidos) {
      try {
        const r = await Fluxo.registrar(services, loja, p, opc);
        if (!r.jaExistia) novos.push({ numero: r.orderNumber, status: r.status });
      } catch (e) {
        erros.push(`${p.number}: ${e.message}`);
      }
    }

    const reavaliados = lista && await etapa('reavaliar', () => Fluxo.reavaliarPendentes(services, loja, opc));
    if (reavaliados?.erros) erros.push(`reavaliar: erro em ${reavaliados.erros} pedido(s), ver o histórico de cada um`);
    const envio = lista && await etapa('enviar', () =>
      Fluxo.enviarAprovados(services, loja, { simular, simularErp: cfg.simularErp, manual, origem, corte: cfg.corte }));
    const conciliacao = await etapa('conferir no Protheus', () => Fluxo.conciliar(services, loja, { origem }));
    if (conciliacao?.erros) erros.push(`conferir no Protheus: ${conciliacao.detalhes.join('; ')}`);
    const emails = env.SHOPIFY_PEDIDOS_ALERTA_EMAILS;
    const alertas = await etapa('mandar os alertas', () => Alertas.enviarPendentes({ Pg }, { emails }));
    // Na rodada manual quem clicou já vê o erro na tela.
    if (!manual) await acompanharFalhas(loja, erros, emails);

    return { loja, simular, lidos: lidos.length, novos, erros, reavaliados, envio, conciliacao, alertas };
  } finally {
    rodando[loja] = false;
  }
}

module.exports = { config, rodar, PREFIXO };
