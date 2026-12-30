// POST /fiscal/nfse/pendentes/enviar { id } — pede ao Protheus para gravar uma NFS-e do Asaas que
// está pendente. NÃO emite nada. Perm 16004: a 16001 também emite NFS-e e por isso não basta.

const { enviar, ErroPendentes } = require('../../services/nfsePendentes');
const requirePerm = (app) => require('../../middlewares/requirePerm')(app)([16004, 0]);

module.exports = (app) => ({
  verb: 'post',
  route: '/nfse/pendentes/enviar',
  middlewares: [requirePerm(app)],

  handler: async (req, res) => {
    const { ID, NOME, CODIGO_PROTHEUS } = req.user[0];
    try {
      return res.json(await enviar(app, {
        id: req.body && req.body.id, req,
        user: { id: ID, nome: String(NOME || '').trim(), codigoProtheus: String(CODIGO_PROTHEUS || '').trim() }
      }));
    } catch (e) {
      if (e instanceof ErroPendentes) return res.status(e.status).json({ message: e.message });
      console.error('Erro fiscal/nfse-pendentes-enviar:', e);
      return res.status(500).json({ message: 'Não foi possível concluir o envio. Se repetir, avise a TI.' });
    }
  }
});
