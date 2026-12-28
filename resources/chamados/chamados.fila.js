// GET /chamados/fila — painel de atendimento (TI).
const { rota } = require('./_rota');
const C = require('../../services/chamadoConsulta');

module.exports = (app) => rota(app, { route: '/fila', ti: true, handler: (req, _res, { Pg, ator }) => C.fila(Pg, { ator, filtros: req.query }) });
