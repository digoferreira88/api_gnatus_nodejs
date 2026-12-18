// POST /integracao/shopify/pedidos/rodar — roda um ciclo do fluxo de pedidos agora:
// lê pedidos novos da loja, envia os aprovados à SZ6010 e concilia o Z6_NUM de volta.
// Perm 8006 / 0. O automático roda pelo scheduler.

const requirePerm = (app) => require('../../middlewares/requirePerm')(app)([8006, 0]);
const Fluxo = require('../../services/shopifyPedidoFluxo');
const Pedidos = require('../../services/shopifyPedidos');
const ShopifyApi = require('../../services/shopifyApi');

module.exports = (app) => ({
  verb: 'post',
  route: '/shopify/pedidos/rodar',
  middlewares: [requirePerm(app)],

  handler: async (req, res) => {
    const { Pg, Protheus } = app.services;
    if (!ShopifyApi.configurado()) {
      return res.status(409).json({ message: 'Shopify não configurado no .env.' });
    }
    try {
      // 1) pedidos novos na loja (os últimos; a idempotência cuida de repetição)
      const novos = await Pedidos.listarRecentes(50);
      const registrados = [];
      for (const p of novos) {
        const r = await Fluxo.registrar({ Pg, Protheus }, p, 'MANUAL');
        if (!r.jaExistia) registrados.push({ numero: r.orderNumber, status: r.status });
      }
      // 2) manda o que está aprovado e 3) lê o retorno do ERP
      const envio = await Fluxo.enviarAprovados({ Pg, Protheus }, { origem: 'MANUAL' });
      const conciliacao = await Fluxo.conciliar({ Pg, Protheus }, { origem: 'MANUAL' });

      return res.json({ ok: true, novos: registrados, envio, conciliacao });
    } catch (err) {
      console.error('Erro shopify/pedidos/rodar:', err);
      return res.status(500).json({ message: 'Erro no ciclo: ' + err.message });
    }
  }
});
