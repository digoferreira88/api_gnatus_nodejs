// GET /producao/prt/quiosque/servicos
// Quiosque: serviços sem OP ATIVOS (embalagem etc. — migration 157) para a grade de
// "Iniciar serviço". tem_padrao = o encerramento exige a quantidade. Perm 14004/14005.

const { PERM_QUIOSQUE, erro } = require('./_prt');

module.exports = (app) => ({
  verb: 'get',
  route: '/prt/quiosque/servicos',
  middlewares: [require('../../middlewares/requirePerm')(app)(PERM_QUIOSQUE)],

  handler: async (req, res) => {
    const { Pg } = app.services;
    try {
      const rows = await Pg.connectAndQuery(`
        SELECT id, nome, unidade, tempo_total_seg IS NOT NULL AS tem_padrao
          FROM tab_prod_prt_servico
         WHERE ativo
         ORDER BY nome`, {});
      return res.json(rows.map((r) => ({ id: r.id, nome: r.nome, unidade: r.unidade, tem_padrao: !!r.tem_padrao })));
    } catch (err) { return erro(res, err, 'prt-quiosque-servicos'); }
  }
});
