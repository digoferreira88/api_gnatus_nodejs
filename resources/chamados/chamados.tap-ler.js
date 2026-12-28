// GET /chamados/detalhe/:id/tap?versao=0 — o termo do projeto, na visão de quem pede.
const { rota, idDaRota } = require('./_rota');
const Tap = require('../../services/tapConsulta');

module.exports = (app) => rota(app, { route: '/detalhe/:id/tap', handler: (req, _res, { Pg, ator }) =>
  Tap.ler(Pg, { ator, chamadoId: idDaRota(req), versao: req.query.versao }) });
