// GET /chamados/tap-pendentes — termos à espera da minha assinatura.
const { rota } = require('./_rota');
const Tap = require('../../services/tapConsulta');

module.exports = (app) => rota(app, { route: '/tap-pendentes', handler: (_req, _res, { Pg, ator }) => Tap.pendentes(Pg, ator.id) });
