// GET /producao/prt/config
// Equipe (ativos e inativos, com nº de apontamentos) + parâmetros. Perm 14005.

const { PERM_GESTOR, carregarParam, erro } = require('./_prt');

module.exports = (app) => ({
  verb: 'get',
  route: '/prt/config',
  middlewares: [require('../../middlewares/requirePerm')(app)(PERM_GESTOR)],

  handler: async (req, res) => {
    const { Pg } = app.services;
    try {
      const equipe = await Pg.connectAndQuery(`
        SELECT c.id, c.nome, c.cpf, c.ativo,
               (SELECT COUNT(*) FROM tab_prod_prt_apontamento a WHERE a.colaborador_id = c.id AND NOT a.cancelado) AS apontamentos
          FROM tab_prod_prt_colaborador c
         ORDER BY c.ativo DESC, c.nome`, {});
      return res.json({
        equipe: equipe.map((e) => ({ id: e.id, nome: e.nome, cpf: e.cpf, ativo: e.ativo, apontamentos: Number(e.apontamentos) })),
        param: await carregarParam(Pg)
      });
    } catch (err) { return erro(res, err, 'prt-config'); }
  }
});
