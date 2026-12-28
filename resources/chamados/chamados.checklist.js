// POST /chamados/detalhe/:id/checklist — { item, feito }. Só a TI.
const { rota, idDaRota, auditar } = require('./_rota');
const A = require('../../services/chamadoAcoes');

module.exports = (app) => rota(app, { verb: 'post', route: '/detalhe/:id/checklist', ti: true, handler: async (req, _res, { Pg, ator }) => {
  const id = idDaRota(req);
  const item = req.body?.item;
  const feito = req.body?.feito === true;
  await A.marcarCheck(Pg, { ator, id, item, feito });
  auditar(app, req, 'CHECKLIST', id, `Chamado ${id}: ${item} ${feito ? 'marcado' : 'desmarcado'}`, { item, feito });
  return { ok: true };
} });
