// GET /integracao/shopify/pedidos — fila de pedidos da loja.
//
// SÓ a permissão 8006 (Financeiro / Liberação Financeira) — a mesma de quem libera
// pedido travado por crédito no Protheus. Decisão do usuário em 02/10: a fila não é
// visível para mais ninguém, nem para a 8007 (somente-visualização). Pedido de
// cliente parado por análise de crédito é informação sensível.

const requirePerm = (app) => require('../../middlewares/requirePerm')(app)([8006, 0]);
const Fluxo = require('../../services/shopifyPedidoFluxo');

module.exports = (app) => ({
  verb: 'get',
  route: '/shopify/pedidos',
  middlewares: [requirePerm(app)],

  handler: async (req, res) => {
    const { Pg } = app.services;
    const status = String(req.query.status || '').trim();
    const limite = Math.min(Math.max(parseInt(req.query.limite, 10) || 100, 1), 500);

    try {
      const filtro = status ? 'WHERE status = @st' : '';
      const linhas = await Pg.connectAndQuery(
        `SELECT order_number, cnpj, cliente_erp, itens, valor, frete, cond_pag, forma_pag,
                status, pedido_erp, erro, decidido_por, decisao_motivo, credito_score,
                TO_CHAR(recebido_em   AT TIME ZONE 'America/Sao_Paulo', 'DD/MM HH24:MI') recebido,
                TO_CHAR(decidido_em   AT TIME ZONE 'America/Sao_Paulo', 'DD/MM HH24:MI') decidido,
                TO_CHAR(enviado_em    AT TIME ZONE 'America/Sao_Paulo', 'DD/MM HH24:MI') enviado,
                TO_CHAR(confirmado_em AT TIME ZONE 'America/Sao_Paulo', 'DD/MM HH24:MI') confirmado,
                EXTRACT(EPOCH FROM (NOW() - enviado_em))/3600 horas_desde_envio
           FROM tab_shopify_pedido ${filtro}
          ORDER BY recebido_em DESC LIMIT @lim`,
        status ? { st: status, lim: limite } : { lim: limite });

      return res.json({ ...(await Fluxo.panorama({ Pg })), pedidos: linhas });
    } catch (err) {
      console.error('Erro shopify/pedidos:', err);
      return res.status(500).json({ message: 'Erro ao ler a fila: ' + err.message });
    }
  }
});
