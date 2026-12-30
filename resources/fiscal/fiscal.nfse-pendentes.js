// GET /fiscal/nfse/pendentes — NFS-e do Asaas que ainda não entraram no Protheus, com o motivo.
// 16001 (NFS-e) vê; 16004 vê e envia. Desligada, responde { ligada: false } e não lê nada.
// ?id=5/11: se essa nota não está mais na lista, `saiu` diz se ela entrou ou se foi cancelada.

const Pendentes = require('../../services/nfsePendentes');
const { config } = require('../../services/nfseEmissao');
const requirePerm = (app) => require('../../middlewares/requirePerm')(app)([16001, 16004, 0]);

module.exports = (app) => ({
  verb: 'get',
  route: '/nfse/pendentes',
  middlewares: [requirePerm(app)],

  handler: async (req, res) => {
    const { ambienteRotulo: ambiente } = config();
    if (!Pendentes.ligada()) return res.json({ ligada: false, ambiente });
    const { ID, CODIGO_PROTHEUS } = req.user[0];
    try {
      const [lista, pode] = await Promise.all([Pendentes.listar(app, { id: req.query.id }), app.services.Pg.connectAndQuery(
        'SELECT 1 FROM tab_intranet_usr_permissoes WHERE id_user = @id AND id_permissao IN (@p0, @p1) LIMIT 1', { id: ID, p0: 0, p1: 16004 })]);
      return res.json({ ligada: true, ambiente, podeEnviar: pode.length > 0, semCodigo: !String(CODIGO_PROTHEUS || '').trim(), ...lista });
    } catch (e) {
      console.error('Erro fiscal/nfse-pendentes:', e.message);
      return res.status(503).json({ message: 'Não foi possível ler as pendências. Tente de novo; se continuar, avise a TI.' });
    }
  }
});
