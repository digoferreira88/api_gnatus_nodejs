// GET /gerencia/aviso-gestor/config — quadro "Avisos aos gestores" da tela de
// configuração do Painel à Vista: liga/desliga, calendário, próximo envio, avisos
// do último ciclo (envio, abertura, ciência, lembrete), testes e gestores. Perm 10005.

const requirePerm = (app) => require('../../middlewares/requirePerm')(app)([10005]);
const Aviso = require('../../services/painelAvisoGravar');

module.exports = (app) => ({
  verb: 'get',
  route: '/aviso-gestor/config',
  middlewares: [requirePerm(app)],

  handler: async (req, res) => {
    try {
      return res.json(await Aviso.resumoConfig(app.services.Pg));
    } catch (err) {
      if (err && err.code === '42P01') return res.status(503).json({ message: 'Tabelas dos avisos ainda não criadas (migration 162).' });
      console.error('gerencia/aviso-gestor-config:', err);
      return res.status(500).json({ message: 'Erro: ' + err.message });
    }
  }
});
