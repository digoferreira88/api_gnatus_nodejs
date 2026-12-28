// GET /chamados/contexto — quem sou eu no módulo e os contadores do menu.
const { rota } = require('./_rota');
const A = require('../../services/chamadoAcoes');
const C = require('../../services/chamadoConsulta');

module.exports = (app) => rota(app, { route: '/contexto', handler: async (_req, _res, { Pg, ator }) => {
  const [liberado, setor, setores, contadores] = await Promise.all([A.estaLiberado(Pg), A.setorDoUsuario(Pg, ator.id), A.listarSetores(Pg), C.contadores(Pg, ator)]);
  return { atendeTI: ator.atendeTI, liberado, setor, setores, contadores };
} });
