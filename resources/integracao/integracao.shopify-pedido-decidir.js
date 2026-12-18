// POST /integracao/shopify/pedidos/:loja/:numero/decidir — aprova ou reprova um pedido
// que espera análise de crédito (boleto, financiamento, Pix/cartão manual).
//
// Perm 8006 (Liberação Financeira). Só pedidos em `aguardando_credito`.
//
// Guarda junto a FOTO do crédito no instante da decisão: o score muda com o tempo e,
// se a liberação for questionada meses depois, o que vale é o número de hoje.

const requirePerm = (app) => require('../../middlewares/requirePerm')(app)([8006, 0]);
const Fluxo = require('../../services/shopifyPedidoFluxo');
const Ciclo = require('../../services/shopifyPedidoCiclo');
const ShopifyApi = require('../../services/shopifyApi');
const Analise = require('../../services/creditoAnalise');
const Auditoria = require('../../services/auditoria');

module.exports = (app) => ({
  verb: 'post',
  route: '/shopify/pedidos/:loja/:numero/decidir',
  middlewares: [requirePerm(app)],

  handler: async (req, res) => {
    const { Pg, Protheus } = app.services;
    const loja = String(req.params.loja || '');
    const numero = parseInt(req.params.numero, 10);
    const aprovado = req.body?.aprovado === true;
    const motivo = String(req.body?.motivo || '').trim();

    if (!ShopifyApi.LOJAS.includes(loja)) return res.status(400).json({ message: 'Loja inválida.' });
    if (!Number.isInteger(numero)) return res.status(400).json({ message: 'Número do pedido inválido.' });
    // Reprovar sem dizer por quê deixa o próximo sem contexto — e o cliente sem resposta.
    if (!aprovado && !motivo) return res.status(400).json({ message: 'Informe o motivo da reprovação.' });

    try {
      const p = (await Pg.connectAndQuery(
        `SELECT cliente_erp, valor FROM tab_shopify_pedido WHERE loja = @loja AND order_number = @n`,
        { loja, n: numero }))[0];
      if (!p) return res.status(404).json({ message: 'Pedido não está na fila.' });

      // Foto do crédito. Best-effort: indisponibilidade do bureau não pode travar a
      // decisão de quem já olhou os dados na tela.
      let score = null, resumo = null;
      const cod = String(p.cliente_erp || '').trim();
      if (cod) {
        try {
          const a = await Analise.montar({ Pg, Protheus }, cod, '01', { contexto: 'SHOPIFY' });
          score = a?._scoreFinal ?? null;
          resumo = [a?._classificacao?.label, a?._status].filter(Boolean).join(' · ') || null;
        } catch (e) { resumo = 'análise indisponível no momento da decisão'; }
      }

      const u = req.user?.[0] || {};
      const usuario = u.nome || u.email || (u.id != null ? String(u.id) : 'desconhecido');
      const r = await Fluxo.decidir({ Pg, Protheus }, loja, numero,
        { aprovado, usuario, motivo, score, resumo, corte: Ciclo.config(loja).corte });

      Auditoria.registrar(app, {
        modulo: 'Shopify', submodulo: 'Pedido', acao: aprovado ? 'APROVAR' : 'REPROVAR',
        severidade: aprovado ? 'INFO' : 'ALERTA', req,
        entidade: 'pedido-loja', entidadeId: `${loja}-${numero}`,
        descricao: `Pedido ${loja.toUpperCase()} #${numero} (R$ ${Number(p.valor || 0).toFixed(2)}, cliente ${cod || '?'}) ` +
                   `${aprovado ? 'APROVADO' : 'REPROVADO'} na análise de crédito${motivo ? ' — ' + motivo : ''}` +
                   `${score != null ? ` · score ${score}` : ''}`,
        meta: { loja, numero, aprovado, score, motivo }
      });

      return res.json({ ok: true, ...r, score, resumo });
    } catch (err) {
      console.error('Erro shopify/pedidos/decidir:', err);
      return res.status(400).json({ message: err.message });
    }
  }
});
