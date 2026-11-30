// GET /producao/prt/painel?mes=YYYY-MM&colaboradorId=
// Painel de produtividade (o "PAINEL" da planilha): KPIs, ranking pela mediana da
// eficiência, OPs na bancada agora, produtos que mais consomem tempo e série mensal.
// mes vazio = todos. A lista "agora na bancada" ignora o mês (é o que está aberto hoje).
// Perm 14005.

const { P, PERM_GESTOR, carregarParam, carregarApontamentos, calcular, erro } = require('./_prt');

module.exports = (app) => ({
  verb: 'get',
  route: '/prt/painel',
  middlewares: [require('../../middlewares/requirePerm')(app)(PERM_GESTOR)],

  handler: async (req, res) => {
    const { Pg } = app.services;
    const mes = /^\d{4}-\d{2}$/.test(String(req.query.mes || '')) ? String(req.query.mes) : null;
    const colaboradorId = req.query.colaboradorId ? Number(req.query.colaboradorId) : null;
    try {
      const param = await carregarParam(Pg);
      const agora = new Date();
      const todas = calcular(await carregarApontamentos(Pg, { colaboradorId }), param, agora);
      const doMes = mes ? todas.filter((l) => l.inicio_em && P.mesDe(new Date(l.inicio_em)) === mes) : todas;

      const equipe = await Pg.connectAndQuery(`SELECT id, nome, ativo FROM tab_prod_prt_colaborador ORDER BY nome`, {});
      const painel = P.montarPainel(doMes, equipe, param);
      painel.andamento = todas
        .filter((l) => l.calc.status === P.STATUS.ANDAMENTO)
        .sort((a, b) => (b.calc.pct_consumido ?? -1) - (a.calc.pct_consumido ?? -1));

      const meses = [...new Set(todas.filter((l) => l.inicio_em).map((l) => P.mesDe(new Date(l.inicio_em))))].sort().reverse();
      return res.json({
        filtro: { mes, colaboradorId },
        param,
        ...painel,
        serie: P.serieMensal(todas, 12, agora),
        meses,
        equipe: equipe.map((e) => ({ id: e.id, nome: e.nome, ativo: e.ativo })),
        alertas: doMes.filter((l) => l.calc.alertas.length).length,
        geradoEm: agora.toISOString()
      });
    } catch (err) { return erro(res, err, 'prt-painel'); }
  }
});
