// GET /producao/prt/apontamento/:id/log
// Histórico de um apontamento (quem iniciou, encerrou, corrigiu). Perm 14005.

const { PERM_GESTOR, erro } = require('./_prt');

module.exports = (app) => ({
  verb: 'get',
  route: '/prt/apontamento/:id/log',
  middlewares: [require('../../middlewares/requirePerm')(app)(PERM_GESTOR)],

  handler: async (req, res) => {
    const { Pg } = app.services;
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) return res.status(400).json({ message: 'Id inválido.' });
    try {
      const rows = await Pg.connectAndQuery(`
        SELECT l.id, l.acao, l.antes, l.depois, l.feito_em, u.nome AS feito_por_nome
          FROM tab_prod_prt_apontamento_log l
          LEFT JOIN tab_intranet_usr u ON u.id = l.feito_por
         WHERE l.apontamento_id = @id
         ORDER BY l.feito_em DESC, l.id DESC`, { id });
      return res.json(rows.map((r) => ({
        id: r.id, acao: r.acao, antes: r.antes, depois: r.depois, feito_em: r.feito_em, feito_por: r.feito_por_nome
      })));
    } catch (err) { return erro(res, err, 'prt-apontamento-log'); }
  }
});
