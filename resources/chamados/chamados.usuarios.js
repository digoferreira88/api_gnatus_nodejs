// GET /chamados/usuarios — quem pode ser solicitante e quem atende (TI).
const { rota } = require('./_rota');
const C = require('../../services/chamadoConsulta');

module.exports = (app) => rota(app, { route: '/usuarios', ti: true, handler: (_req, _res, { Pg }) => C.usuarios(Pg) });
