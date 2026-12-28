// GET /chamados/detalhe/:id — na visão de quem pede.
const { rota, idDaRota } = require('./_rota');
const C = require('../../services/chamadoConsulta');

module.exports = (app) => rota(app, { route: '/detalhe/:id', handler: (req, _res, { Pg, ator }) => C.detalhe(Pg, { ator, id: idDaRota(req) }) });
