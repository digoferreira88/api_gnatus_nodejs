// GET /chamados/config — tipos e chave "liberado para todos" (TI).
const { rota } = require('./_rota');
const C = require('../../services/chamadoConsulta');

module.exports = (app) => rota(app, { route: '/config', ti: true, handler: (_req, _res, { Pg }) => C.lerConfig(Pg) });
