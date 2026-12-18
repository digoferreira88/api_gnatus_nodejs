// GET /fiscal/validador/planilha-cadastro?aba=&sit=&uso=&q=&filial= — a lista filtrada da
// visão Cadastros em .xlsx (todas as linhas, não só a página). Perm 16002.

const VF = require('../../services/validadorFiscal');
const { planilhaCadastro } = require('../../services/validadorFiscalPlanilha');
const requirePerm = (app) => require('../../middlewares/requirePerm')(app)([16002, 0]);

module.exports = (app) => ({
  verb: 'get',
  route: '/validador/planilha-cadastro',
  middlewares: [requirePerm(app)],

  handler: async (req, res) => {
    try {
      const r = VF.consultarCadastro(req.query);
      if (!r) return res.status(404).json({ message: 'Os cadastros ainda não foram lidos.' });
      const corpo = await planilhaCadastro(r.d, r.a, r.regs, r.texto);
      res.set('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.set('Content-Disposition', `attachment; filename="validador-cadastro-${r.f.aba}-${r.d.gerado.slice(0, 10)}.xlsx"`);
      return res.send(corpo);
    } catch (err) {
      console.error('Erro fiscal/validador-planilha-cadastro:', err);
      return res.status(500).json({ message: 'Não foi possível gerar a planilha.' });
    }
  }
});
