// GET /chamados/meus?situacao=abertos|finalizados
const { rota } = require('./_rota');
const C = require('../../services/chamadoConsulta');

module.exports = (app) => rota(app, { route: '/meus', handler: (req, _res, { Pg, ator }) => C.meus(Pg, ator.id, req.query.situacao) });
