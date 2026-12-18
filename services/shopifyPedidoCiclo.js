// Ciclo do fluxo de pedidos de uma loja Shopify → Protheus (SZ6010).
//
// Uma rodada: lê os pedidos dos últimos 7 dias → registra os novos → reavalia os
// pendentes → (B2C) cadastra clientes novos pelo REST → envia os aprovados à staging
// → confere o número devolvido pelo Protheus → manda os alertas.
//
// Chaves do .env por loja (b2b = SHOPIFY_PEDIDOS_*, b2c = SHOPIFY_B2C_PEDIDOS_*):
//   *_ATIVO=1     liga a rodada do agendador (padrão: desligado)
//   *_SIMULAR=0   grava de verdade na SZ6010 (padrão: só simula)
//   *_CORTE=N     primeiro pedido a integrar; sem ele a loja não roda
//   SHOPIFY_B2C_CADASTRO_ATIVO=1  chama o REST de cliente do Protheus (só B2C)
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
    cadastroAtivo: loja === 'b2c' && env.SHOPIFY_B2C_CADASTRO_ATIVO === '1',
  };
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

    const lidos = await Pedidos.listarDesde(loja, { dias: 7 });
    const novos = [];
    const erros = [];
    for (const p of lidos) {
      try {
        const r = await Fluxo.registrar(services, loja, p, opc);
        if (!r.jaExistia) novos.push({ numero: r.orderNumber, status: r.status });
      } catch (e) {
        erros.push(`${p.number}: ${e.message}`);
      }
    }

    const reavaliados = await Fluxo.reavaliarPendentes(services, loja, opc);
    const cadastro = cfg.cadastroAtivo
      ? await Fluxo.cadastrarPendentes({ Pg }, loja, { simular, origem })
      : null;
    const envio = await Fluxo.enviarAprovados(services, loja, { simular, origem, corte: cfg.corte });
    const conciliacao = await Fluxo.conciliar(services, loja, { origem });
    const alertas = await Alertas.enviarPendentes({ Pg }, { emails: env.SHOPIFY_PEDIDOS_ALERTA_EMAILS });

    return { loja, simular, lidos: lidos.length, novos, erros, reavaliados, cadastro, envio, conciliacao, alertas };
  } finally {
    rodando[loja] = false;
  }
}

module.exports = { config, rodar, PREFIXO };
