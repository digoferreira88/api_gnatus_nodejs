// GET /producao/prt/quiosque/colaborador/:id
// Quiosque: OPs em andamento da colaboradora (para finalizar) + as encerradas nas
// últimas 24h, com tempo decorrido e % do padrão já consumido. Perm 14004/14005.

const { PERM_QUIOSQUE, carregarParam, carregarApontamentos, calcular, erro } = require('./_prt');

module.exports = (app) => ({
  verb: 'get',
  route: '/prt/quiosque/colaborador/:id',
  middlewares: [require('../../middlewares/requirePerm')(app)(PERM_QUIOSQUE)],

  handler: async (req, res) => {
    const { Pg } = app.services;
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) return res.status(400).json({ message: 'Colaborador inválido.' });
    try {
      const c = await Pg.connectAndQuery(`SELECT id, nome, ativo FROM tab_prod_prt_colaborador WHERE id = @id`, { id });
      if (!c.length || !c[0].ativo) return res.status(404).json({ message: 'Colaborador não encontrado ou inativo.' });

      const param = await carregarParam(Pg);
      const abertos = calcular(await carregarApontamentos(Pg, { colaboradorId: id, somenteAbertos: true }), param);
      const desde = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
      const recentes = calcular(await carregarApontamentos(Pg, { colaboradorId: id, desde }), param)
        .filter((a) => a.fim_em)
        .slice(0, 10);
      return res.json({ colaborador: { id: c[0].id, nome: c[0].nome }, abertos, recentes, param });
    } catch (err) { return erro(res, err, 'prt-quiosque-colaborador'); }
  }
});
