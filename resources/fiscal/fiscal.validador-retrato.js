// GET /fiscal/validador/retrato — resultado da última carga do Validador da Reforma
// (49 verificações com os registros). 404 = ainda não houve carga. Perm 16002.

const VF = require('../../services/validadorFiscal');
const requirePerm = (app) => require('../../middlewares/requirePerm')(app)([16002, 0]);

module.exports = (app) => ({
  verb: 'get',
  route: '/validador/retrato',
  middlewares: [requirePerm(app)],

  handler: async (req, res) => {
    const caminho = VF.caminhoRetrato();
    if (!caminho) return res.status(404).json({ message: 'Ainda não há dados: nenhuma sincronização terminou.' });
    res.set('Cache-Control', 'no-store');
    return res.sendFile(caminho, { cacheControl: false, dotfiles: 'allow' }, (err) => {
      if (!err || res.headersSent) return;
      console.error('Erro fiscal/validador-retrato:', err.message);
      res.status(500).json({ message: 'Não foi possível ler os dados da última sincronização.' });
    });
  }
});
