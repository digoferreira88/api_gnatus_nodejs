// POST /gerencia/aviso-gestor/publico/:token  (ANÔNIMO)
// Body: { respostas: [{ cardId, acao: COBRAR|REDISTRIBUIR|ENCERRAR|REPASSAR, prazo?, setorDestino?, obs? }] }
// Registra a ciência do gestor. Exige ação em todo card ainda pendente; depois de
// registrada não muda mais (409). Aviso substituído por um mais novo: 410.

const rateLimit = require('express-rate-limit');
const Aviso = require('../../services/painelAvisoGravar');

const limitador = rateLimit({ windowMs: 15 * 60 * 1000, max: 20, standardHeaders: true, legacyHeaders: false,
  message: { message: 'Muitas tentativas. Tente em alguns minutos.' } });

module.exports = (app) => ({
  verb: 'post',
  route: '/aviso-gestor/publico/:token',
  anonymous: true,
  middlewares: [limitador],

  handler: async (req, res) => {
    try {
      const respostas = Array.isArray(req.body?.respostas) ? req.body.respostas.slice(0, 20) : [];
      const r = await Aviso.registrarCiencia(app.services.Pg, req.params.token, respostas);
      if (r.status !== 200) return res.status(r.status).json({ message: r.erro });
      return res.json({ ok: true, tipo: r.tipo });
    } catch (err) {
      console.error('gerencia/aviso-gestor-publico-ciencia:', err);
      return res.status(500).json({ message: 'Erro ao registrar a ciência.' });
    }
  }
});
