// POST /chamados/detalhe/:id/checklist — { item, feito }. Só a TI.
const { rota, idDaRota } = require('./_rota');
const A = require('../../services/chamadoAcoes');

module.exports = (app) => rota(app, { verb: 'post', route: '/detalhe/:id/checklist', ti: true, handler: async (req, _res, { Pg, ator }) => {
  await A.marcarCheck(Pg, { ator, id: idDaRota(req), item: req.body?.item, feito: req.body?.feito === true });
  return { ok: true };
} });
