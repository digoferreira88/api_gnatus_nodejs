// POST /fiscal/validador/sincronizar — relê o Protheus (só SELECT) e recalcula.
// 202 = começou; 409 = já havia uma em andamento (a tela acompanha a mesma). Perm 16002.

const VF = require('../../services/validadorFiscal');
const Auditoria = require('../../services/auditoria');
const requirePerm = (app) => require('../../middlewares/requirePerm')(app)([16002, 0]);

module.exports = (app) => ({
  verb: 'post',
  route: '/validador/sincronizar',
  middlewares: [requirePerm(app)],

  handler: async (req, res) => {
    const { iniciou } = VF.iniciarCarga(app, { origem: 'botao' });
    if (!iniciou) return res.status(409).json({ message: 'Já existe uma sincronização em andamento.' });
    Auditoria.registrar(app, {
      modulo: 'Fiscal', submodulo: 'ValidadorReforma', acao: 'SINCRONIZAR', severidade: 'INFO', req,
      descricao: 'Pediu a sincronização do Validador da Reforma com o Protheus'
    });
    return res.status(202).json({ iniciou: true });
  }
});
