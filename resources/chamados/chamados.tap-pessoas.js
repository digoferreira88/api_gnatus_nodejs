// GET /chamados/tap-pessoas — usuários ativos, para indicar gestor, patrocinador e supervisor.
const { rota } = require('./_rota');
const Tap = require('../../services/tapConsulta');

module.exports = (app) => rota(app, { route: '/tap-pessoas', handler: (_req, _res, { Pg }) => Tap.pessoas(Pg) });
