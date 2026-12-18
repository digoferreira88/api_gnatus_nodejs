// GET /fiscal/validador/status — andamento da carga (ou como terminou a última). Perm 16002.

const VF = require('../../services/validadorFiscal');
const requirePerm = (app) => require('../../middlewares/requirePerm')(app)([16002, 0]);

module.exports = (app) => ({
  verb: 'get',
  route: '/validador/status',
  middlewares: [requirePerm(app)],
  handler: async (req, res) => res.set('Cache-Control', 'no-store').json(VF.status())
});
