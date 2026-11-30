// DELETE /producao/prt/tempo/:produto
// Remove o tempo padrão de um produto (as OPs dele passam a "SEM TEMPO PADRÃO"). Perm 14005.

const { P, PERM_GESTOR, erro } = require('./_prt');

module.exports = (app) => ({
  verb: 'delete',
  route: '/prt/tempo/:produto',
  middlewares: [require('../../middlewares/requirePerm')(app)(PERM_GESTOR)],

  handler: async (req, res) => {
    const { Pg } = app.services;
    const produto = P.codProduto(req.params.produto);
    try {
      const r = await Pg.connectAndQuery(`DELETE FROM tab_prod_prt_tempo_padrao WHERE produto_codigo = @p RETURNING produto_codigo`, { p: produto });
      if (!r.length) return res.status(404).json({ message: 'Produto sem tempo cadastrado.' });
      return res.json({ ok: true });
    } catch (err) { return erro(res, err, 'prt-tempo-excluir'); }
  }
});
