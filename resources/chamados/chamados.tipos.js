// GET /chamados/tipos — tipos e perguntas do formulário. A TI recebe também os inativos.
const { rota } = require('./_rota');
const C = require('../../services/chamadoConsulta');

module.exports = (app) => rota(app, { route: '/tipos', handler: (_req, _res, { Pg, ator }) => C.tipos(Pg, ator) });
