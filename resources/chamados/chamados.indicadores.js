// GET /chamados/indicadores?de=YYYY-MM-DD&ate=YYYY-MM-DD (TI)
const { rota } = require('./_rota');
const C = require('../../services/chamadoConsulta');

module.exports = (app) => rota(app, { route: '/indicadores', ti: true, handler: (req, _res, { Pg }) => C.indicadores(Pg, { de: req.query.de, ate: req.query.ate }) });
