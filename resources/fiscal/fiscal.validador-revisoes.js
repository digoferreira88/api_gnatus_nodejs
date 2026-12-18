// GET /fiscal/validador/revisoes — verificações marcadas como revisadas pela equipe:
// { <id da verificação>: { q, data, nome } }. Perm 16002.

const requirePerm = (app) => require('../../middlewares/requirePerm')(app)([16002, 0]);

module.exports = (app) => ({
  verb: 'get',
  route: '/validador/revisoes',
  middlewares: [requirePerm(app)],

  handler: async (req, res) => {
    try {
      const linhas = await app.services.Pg.connectAndQuery(`
        SELECT r.verificacao_id id, r.quantidade q, u.nome,
               to_char(r.revisado_em AT TIME ZONE 'America/Sao_Paulo', 'DD/MM/YYYY') AS data
          FROM tab_fiscal_validador_revisao r
          LEFT JOIN tab_intranet_usr u ON u.id = r.revisado_por`);
      return res.set('Cache-Control', 'no-store')
        .json(Object.fromEntries(linhas.map(({ id, q, data, nome }) => [id, { q, data, nome: nome || '' }])));
    } catch (err) {
      console.error('Erro fiscal/validador-revisoes:', err);
      return res.status(500).json({ message: 'Não foi possível ler as revisões.' });
    }
  }
});
