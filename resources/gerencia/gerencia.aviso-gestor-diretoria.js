// GET /gerencia/aviso-gestor/diretoria?de=AAAA-MM-DD&ate=AAAA-MM-DD&teste=1 — painel
// da diretoria dos avisos aos gestores: uma linha por gestor (envio, abertura,
// ciência, cards assumidos e se andaram), evolução de 8 semanas e os cards sem
// gestor para cobrar. Só lê. Perm 10005 (avalia pessoas; a 10004 é da TV).

const requirePerm = (app) => require('../../middlewares/requirePerm')(app)([10005]);
const Diretoria = require('../../services/painelAvisoDiretoria');

module.exports = (app) => ({
  verb: 'get',
  route: '/aviso-gestor/diretoria',
  middlewares: [requirePerm(app)],

  handler: async (req, res) => {
    const q = req.query || {};
    const per = Diretoria.periodoValido({ de: q.de, ate: q.ate });
    if (!per.ok) return res.status(400).json({ message: per.erro });
    try {
      const r = await Diretoria.carregarDiretoria(app.services.Pg, { de: per.de, ate: per.ate, teste: q.teste === '1' });
      if (r.erro) return res.status(400).json({ message: r.erro });
      return res.json(r);
    } catch (err) {
      if (err && err.code === '42P01') return res.status(503).json({ message: 'Tabelas dos avisos ainda não criadas (migration 162).' });
      console.error('gerencia/aviso-gestor-diretoria:', err);
      return res.status(500).json({ message: 'Erro: ' + err.message });
    }
  }
});
