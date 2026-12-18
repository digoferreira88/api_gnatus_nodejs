// POST /integracao/shopify/pedidos/rodar  { loja: 'b2b' | 'b2c' } — roda um ciclo do
// fluxo de pedidos da loja agora. Perm 8006 / 0. O automático roda pelo agendador.
//
// Com a loja desligada no .env a rodada manual acontece, mas só em simulação: o
// botão da tela nunca grava no Protheus por uma loja que ninguém ligou.

const requirePerm = (app) => require('../../middlewares/requirePerm')(app)([8006, 0]);
const Ciclo = require('../../services/shopifyPedidoCiclo');
const ShopifyApi = require('../../services/shopifyApi');

module.exports = (app) => ({
  verb: 'post',
  route: '/shopify/pedidos/rodar',
  middlewares: [requirePerm(app)],

  handler: async (req, res) => {
    const loja = String(req.body?.loja || '');
    if (!ShopifyApi.LOJAS.includes(loja)) return res.status(400).json({ message: 'Loja inválida.' });
    try {
      const r = await Ciclo.rodar(app.services, loja, { origem: 'MANUAL', manual: true });
      if (r.pulado) return res.status(409).json({ message: `Ciclo não rodou: ${r.pulado}.`, ...r });
      return res.json({ ok: true, ...r });
    } catch (err) {
      console.error('Erro shopify/pedidos/rodar:', err);
      return res.status(500).json({ message: 'Erro no ciclo: ' + err.message });
    }
  }
});
