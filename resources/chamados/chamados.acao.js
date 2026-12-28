// POST /chamados/detalhe/:id/acao — { acao, dados }. Ações em services/chamadoAcoes.js.
const { rota, idDaRota, auditar } = require('./_rota');
const A = require('../../services/chamadoAcoes');

module.exports = (app) => rota(app, { verb: 'post', route: '/detalhe/:id/acao', handler: async (req, _res, { Pg, ator }) => {
  const id = idDaRota(req);
  const { acao, dados } = req.body || {};
  const r = await A.executar(Pg, { ator, id, acao: String(acao), dados });
  if (ator.atendeTI) auditar(app, req, acao.toUpperCase(), id, `Chamado ${id}: ${acao}`, { dados, status: r.status });
  return r;
} });
