// GET /fiscal/validador/cadastro?aba=prod|cli|forn|regras&sit=&uso=&q=&filial=&inicio=&qtd=
// Uma página da visão Cadastros, filtrada aqui (são dezenas de milhares de registros). Perm 16002.

const VF = require('../../services/validadorFiscal');
const requirePerm = (app) => require('../../middlewares/requirePerm')(app)([16002, 0]);

module.exports = (app) => ({
  verb: 'get',
  route: '/validador/cadastro',
  middlewares: [requirePerm(app)],

  handler: async (req, res) => {
    try {
      const pagina = VF.paginaCadastro(req.query);
      if (!pagina) return res.status(404).json({ message: 'Os cadastros ainda não foram lidos.' });
      return res.set('Cache-Control', 'no-store').json(pagina);
    } catch (err) {
      console.error('Erro fiscal/validador-cadastro:', err);
      return res.status(500).json({ message: 'Não foi possível ler os cadastros.' });
    }
  }
});
