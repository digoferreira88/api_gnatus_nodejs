// PUT /chamados/config — { liberado, tipos: [{ codigo, nome, dias, ativo }] } (TI).
const { rota, auditar } = require('./_rota');
const C = require('../../services/chamadoConsulta');

module.exports = (app) => rota(app, { verb: 'put', route: '/config', ti: true, handler: async (req, _res, { Pg }) => {
  const antes = await C.lerConfig(Pg);
  await C.salvarConfig(Pg, req.body || {});
  const depois = await C.lerConfig(Pg);
  auditar(app, req, 'CONFIGURAR', 'config', 'Alterou a configuração dos chamados de TI', { antes, depois });
  return depois;
} });
