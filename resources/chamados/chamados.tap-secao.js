// PUT /chamados/detalhe/:id/tap/secao — { secao, valor, revisao }. Salva uma seção do termo.
const { rota, idDaRota, auditar } = require('./_rota');
const Tap = require('../../services/tapAcoes');

module.exports = (app) => rota(app, { verb: 'put', route: '/detalhe/:id/tap/secao', handler: async (req, _res, { Pg, ator }) => {
  const id = idDaRota(req);
  const { secao, valor, revisao } = req.body || {};
  const r = await Tap.salvarSecao(Pg, { ator, chamadoId: id, secao, valor, revisao });
  if (ator.atendeTI) auditar(app, req, 'TAP_EDITAR', id, `Termo do chamado ${id}: seção ${secao}`, { secao, revisao: r.revisao });
  return r;
} });
