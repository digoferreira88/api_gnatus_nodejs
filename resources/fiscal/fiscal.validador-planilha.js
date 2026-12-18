// GET /fiscal/validador/planilha?id=&filial= — .xlsx com o resumo e uma aba por verificação
// (ou só a verificação pedida em id). Perm 16002.

const VF = require('../../services/validadorFiscal');
const { planilhaVerificacoes } = require('../../services/validadorFiscalPlanilha');
const requirePerm = (app) => require('../../middlewares/requirePerm')(app)([16002, 0]);

module.exports = (app) => ({
  verb: 'get',
  route: '/validador/planilha',
  middlewares: [requirePerm(app)],

  handler: async (req, res) => {
    try {
      const retrato = VF.lerRetrato();
      if (!retrato) return res.status(404).json({ message: 'Ainda não há dados para exportar.' });
      const filial = VF.limparFilial(req.query.filial);
      const id = String(req.query.id || '').replace(/[^0-9a-z]/g, '').slice(0, 10);
      const corpo = await planilhaVerificacoes(retrato, { filial, id });
      const nome = ['validador-reforma', id, filial && `filial${filial}`, retrato.gerado.slice(0, 10)].filter(Boolean).join('-');
      res.set('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.set('Content-Disposition', `attachment; filename="${nome}.xlsx"`);
      return res.send(corpo);
    } catch (err) {
      console.error('Erro fiscal/validador-planilha:', err);
      return res.status(500).json({ message: 'Não foi possível gerar a planilha.' });
    }
  }
});
