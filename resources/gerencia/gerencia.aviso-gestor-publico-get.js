// GET /gerencia/aviso-gestor/publico/:token  (ANÔNIMO — link pessoal do aviso semanal)
// Página do gestor: os números do momento do envio, os cards que pedem ação com a
// situação de agora e o que ele já registrou. Não expõe telefone nem o link de
// outro aviso; aviso substituído só diz que existe um mais novo.

const rateLimit = require('express-rate-limit');
const Aviso = require('../../services/painelAvisoGravar');

const limitador = rateLimit({ windowMs: 15 * 60 * 1000, max: 120, standardHeaders: true, legacyHeaders: false,
  message: { message: 'Muitas requisições. Tente em alguns minutos.' } });

module.exports = (app) => ({
  verb: 'get',
  route: '/aviso-gestor/publico/:token',
  anonymous: true,
  middlewares: [limitador],

  handler: async (req, res) => {
    try {
      const r = await Aviso.carregarPagina(app.services.Pg, req.params.token);
      if (r.estado === 'INVALIDO') return res.status(404).json({ estado: 'INVALIDO', message: 'Link inválido.' });
      return res.json(r);
    } catch (err) {
      console.error('gerencia/aviso-gestor-publico-get:', err);
      return res.status(500).json({ message: 'Erro ao carregar o aviso.' });
    }
  }
});
