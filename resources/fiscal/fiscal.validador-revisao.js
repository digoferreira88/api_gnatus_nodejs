// PUT /fiscal/validador/revisao { id, revisada } — marca ou desmarca a verificação como
// revisada, para toda a equipe. A quantidade gravada é a da última carga: se aparecer
// registro novo, a tela volta a acusar. Perm 16002.

const VF = require('../../services/validadorFiscal');
const Auditoria = require('../../services/auditoria');
const requirePerm = (app) => require('../../middlewares/requirePerm')(app)([16002, 0]);

module.exports = (app) => ({
  verb: 'put',
  route: '/validador/revisao',
  middlewares: [requirePerm(app)],

  handler: async (req, res) => {
    const { id, revisada } = req.body || {};
    if (typeof id !== 'string' || typeof revisada !== 'boolean') return res.status(400).json({ message: 'Informe a verificação e se ela foi revisada.' });
    try {
      const retrato = VF.lerRetrato();
      const v = retrato && retrato.verificacoes.find((x) => x.id === id);
      if (!v) return res.status(404).json({ message: 'Verificação não encontrada na última sincronização.' });

      const { Pg } = app.services;
      const { q } = VF.medir(v, '');
      if (revisada) {
        await Pg.connectAndQuery(`
          INSERT INTO tab_fiscal_validador_revisao (verificacao_id, quantidade, revisado_por)
          VALUES (@id, @q, @u)
          ON CONFLICT (verificacao_id) DO UPDATE
             SET quantidade = EXCLUDED.quantidade, revisado_por = EXCLUDED.revisado_por, revisado_em = NOW()`,
        { id, q, u: req.user[0].ID });
      } else {
        await Pg.connectAndQuery('DELETE FROM tab_fiscal_validador_revisao WHERE verificacao_id = @id', { id });
      }
      Auditoria.registrar(app, {
        modulo: 'Fiscal', submodulo: 'ValidadorReforma', acao: revisada ? 'REVISAR' : 'DESFAZER_REVISAO', severidade: 'INFO', req,
        entidade: 'validador_verificacao', entidadeId: id,
        descricao: `${revisada ? 'Marcou como revisada' : 'Desfez a revisão de'} "${v.titulo}" (${q} registros)`
      });
      return res.json({ id, revisada, q });
    } catch (err) {
      console.error('Erro fiscal/validador-revisao:', err);
      return res.status(500).json({ message: 'Não foi possível salvar a revisão.' });
    }
  }
});
