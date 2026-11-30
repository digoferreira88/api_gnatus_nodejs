// GET /producao/prt/quiosque/equipe
// Quiosque da bancada: lista as colaboradoras ativas (tela "Quem é você?") com
// quantas OPs cada uma tem em andamento. Perm 14004 (quiosque) ou 14005 (gestor).

const { PERM_QUIOSQUE, erro } = require('./_prt');

module.exports = (app) => ({
  verb: 'get',
  route: '/prt/quiosque/equipe',
  middlewares: [require('../../middlewares/requirePerm')(app)(PERM_QUIOSQUE)],

  handler: async (req, res) => {
    const { Pg } = app.services;
    try {
      const rows = await Pg.connectAndQuery(`
        SELECT c.id, c.nome,
               (SELECT COUNT(*) FROM tab_prod_prt_apontamento a
                 WHERE a.colaborador_id = c.id AND a.fim_em IS NULL
                   AND a.inicio_em IS NOT NULL AND NOT a.cancelado) AS em_andamento
          FROM tab_prod_prt_colaborador c
         WHERE c.ativo
         ORDER BY c.nome`, {});
      return res.json(rows.map((r) => ({ id: r.id, nome: r.nome, em_andamento: Number(r.em_andamento) })));
    } catch (err) { return erro(res, err, 'prt-quiosque-equipe'); }
  }
});
