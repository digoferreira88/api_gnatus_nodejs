// GET /gerencia/aviso-gestor/diretoria/aviso/:id — um aviso como o gestor viu (os
// números guardados no envio e os cards listados), com o que ele registrou e o
// resultado de agora. Não conta como abertura do gestor. Perm 10005.

const requirePerm = (app) => require('../../middlewares/requirePerm')(app)([10005]);
const Diretoria = require('../../services/painelAvisoDiretoria');

module.exports = (app) => ({
  verb: 'get',
  route: '/aviso-gestor/diretoria/aviso/:id',
  middlewares: [requirePerm(app)],

  handler: async (req, res) => {
    try {
      const r = await Diretoria.avisoDaDiretoria(app.services.Pg, req.params.id);
      if (!r) return res.status(404).json({ message: 'Aviso não encontrado.' });
      return res.json(r);
    } catch (err) {
      if (err && err.code === '42P01') return res.status(503).json({ message: 'Tabelas dos avisos ainda não criadas (migration 162).' });
      console.error('gerencia/aviso-gestor-diretoria-aviso:', err);
      return res.status(500).json({ message: 'Erro: ' + err.message });
    }
  }
});
