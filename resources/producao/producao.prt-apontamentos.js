// GET /producao/prt/apontamentos?mes=&colaboradorId=&busca=&tipo=op|servico&filtro=todos|andamento|encerrado|alerta|cancelado
// Lista de apontamentos (a aba MONITORAMENTO da planilha) com os campos calculados.
// tipo vazio = OPs e serviços sem OP (migration 157). Perm 14005.

const { P, PERM_GESTOR, carregarParam, carregarApontamentos, calcular, erro } = require('./_prt');

module.exports = (app) => ({
  verb: 'get',
  route: '/prt/apontamentos',
  middlewares: [require('../../middlewares/requirePerm')(app)(PERM_GESTOR)],

  handler: async (req, res) => {
    const { Pg } = app.services;
    const filtro = String(req.query.filtro || 'todos');
    try {
      const param = await carregarParam(Pg);
      let linhas = calcular(await carregarApontamentos(Pg, {
        mes: req.query.mes || null,
        colaboradorId: req.query.colaboradorId || null,
        busca: req.query.busca || null,
        tipo: req.query.tipo || null,
        incluirCancelados: filtro === 'cancelado'
      }), param);
      if (filtro === 'andamento') linhas = linhas.filter((l) => l.calc.status === P.STATUS.ANDAMENTO);
      else if (filtro === 'encerrado') linhas = linhas.filter((l) => l.calc.status === P.STATUS.ENCERRADO);
      else if (filtro === 'alerta') linhas = linhas.filter((l) => l.calc.alertas.length);
      else if (filtro === 'cancelado') linhas = linhas.filter((l) => l.cancelado);
      return res.json({ total: linhas.length, linhas, param });
    } catch (err) { return erro(res, err, 'prt-apontamentos'); }
  }
});
