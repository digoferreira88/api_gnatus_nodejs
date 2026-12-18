// GET /integracao/shopify/pedidos?loja=b2b|b2c&status= — fila de pedidos das lojas.
//
// Perm 8006 (Liberação Financeira) vê tudo. Perm 8010 (equipe de cadastro) vê só os
// pedidos parados à espera do cadastro do cliente no Protheus, sem os dados de
// crédito: pedido parado por análise de crédito é informação sensível (decisão de
// 02/10, mantida).

const requirePerm = (app) => require('../../middlewares/requirePerm')(app)([8006, 8010, 0]);
const Fluxo = require('../../services/shopifyPedidoFluxo');
const Ciclo = require('../../services/shopifyPedidoCiclo');
const ShopifyApi = require('../../services/shopifyApi');
const { temPerm } = require('../universidade/_perms');

const SO_FINANCEIRO = new Set(['cond_pag', 'forma_pag', 'credito_score', 'credito_resumo', 'decisao_motivo', 'decidido_por', 'simulacao']);

// O serviço Pg devolve cada coluna duas vezes (minúscula e MAIÚSCULA). A tela usa só
// as minúsculas; as maiúsculas saem para o dado de crédito não sobrar na resposta de
// quem não pode vê-lo.
function linhaVisivel(linha, financeiro) {
  const v = {};
  for (const [k, val] of Object.entries(linha)) {
    if (k !== k.toLowerCase()) continue;
    if (!financeiro && SO_FINANCEIRO.has(k)) continue;
    v[k] = val;
  }
  return v;
}

const rota = (app) => ({
  verb: 'get',
  route: '/shopify/pedidos',
  middlewares: [requirePerm(app)],

  handler: async (req, res) => {
    const { Pg } = app.services;
    const loja = String(req.query.loja || '').trim();
    if (loja && !ShopifyApi.LOJAS.includes(loja)) return res.status(400).json({ message: 'Loja inválida.' });
    const limite = Math.min(Math.max(parseInt(req.query.limite, 10) || 200, 1), 500);

    try {
      const financeiro = await temPerm(Pg, req.user?.[0]?.id, [8006]);
      const status = financeiro ? String(req.query.status || '').trim() : 'aguardando_cadastro';

      const linhas = await Pg.connectAndQuery(
        `SELECT p.loja, p.order_number, cnpj, cliente_erp, itens, valor, frete, cond_pag, forma_pag,
                status, motivo, pedido_erp, erro, cadastro, cadastro_erro, cadastro_tentativas,
                decidido_por, decisao_motivo, credito_score, credito_resumo,
                TO_CHAR(recebido_em   AT TIME ZONE 'America/Sao_Paulo', 'DD/MM HH24:MI') recebido,
                TO_CHAR(status_desde  AT TIME ZONE 'America/Sao_Paulo', 'DD/MM HH24:MI') status_desde,
                TO_CHAR(decidido_em   AT TIME ZONE 'America/Sao_Paulo', 'DD/MM HH24:MI') decidido,
                TO_CHAR(enviado_em    AT TIME ZONE 'America/Sao_Paulo', 'DD/MM HH24:MI') enviado,
                TO_CHAR(confirmado_em AT TIME ZONE 'America/Sao_Paulo', 'DD/MM HH24:MI') confirmado,
                TO_CHAR(cancelado_loja_em AT TIME ZONE 'America/Sao_Paulo', 'DD/MM HH24:MI') cancelado_loja,
                TO_CHAR(simulado_em   AT TIME ZONE 'America/Sao_Paulo', 'DD/MM HH24:MI') simulado,
                CASE WHEN simulado_em IS NOT NULL THEN
                  (SELECT g.detalhe FROM tab_shopify_pedido_log g
                    WHERE g.loja = p.loja AND g.order_number = p.order_number AND g.acao = 'simulado'
                    ORDER BY g.id DESC LIMIT 1) END simulacao,
                ROUND((EXTRACT(EPOCH FROM (NOW() - status_desde)) / 3600)::numeric, 1)::float horas_no_status,
                ROUND((EXTRACT(EPOCH FROM (NOW() - enviado_em)) / 3600)::numeric, 1)::float horas_desde_envio
           FROM tab_shopify_pedido p
          WHERE (@loja::text IS NULL OR p.loja = @loja)
            AND (@st::text IS NULL OR p.status = @st)
          ORDER BY p.recebido_em DESC LIMIT @lim`,
        { loja: loja || null, st: status || null, lim: limite });

      const pedidos = linhas.map((l) => linhaVisivel(l, financeiro));

      const config = {};
      for (const l of ShopifyApi.LOJAS) {
        config[l] = { ...Ciclo.config(l), credencial: ShopifyApi.loja(l).configurado() };
      }

      return res.json({
        financeiro,
        config,
        panorama: financeiro ? await Fluxo.panorama({ Pg }, loja || null) : null,
        pedidos
      });
    } catch (err) {
      console.error('Erro shopify/pedidos:', err);
      return res.status(500).json({ message: 'Erro ao ler a fila: ' + err.message });
    }
  }
});

module.exports = rota;
module.exports.linhaVisivel = linhaVisivel;
