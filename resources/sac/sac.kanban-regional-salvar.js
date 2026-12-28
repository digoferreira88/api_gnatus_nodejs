// POST /sac/kanban-regional/:idUser — substitui região, BUs e vendedores do gerente
// regional no Kanban de Pedidos. Body: { ufs, bus, vendedores }. Perm 1028.

const Escopo = require('../../services/kanbanEscopo');
const Auditoria = require('../../services/auditoria');
const requirePerm = (app) => require('../../middlewares/requirePerm')(app)([1028]);

module.exports = (app) => ({
  verb: 'post',
  route: '/kanban-regional/:idUser',
  middlewares: [requirePerm(app)],

  handler: async (req, res) => {
    const { Pg } = app.services;
    const idUser = Number(req.params.idUser);
    if (!Number.isInteger(idUser) || idUser <= 0) return res.status(400).json({ message: 'Usuário inválido.' });
    try {
      const novo = Escopo.normalizarCadastro(req.body);
      const usr = await Pg.connectAndQuery(`SELECT nome FROM tab_intranet_usr WHERE id = @id`, { id: idUser });
      if (!usr.length) return res.status(404).json({ message: 'Usuário não encontrado.' });
      const antes = await Escopo.lerCadastro(app, idUser);
      await Pg.connectAndQuery(`
        INSERT INTO tab_kanban_regional_usuario (id_user, ufs, bus, vendedores, atualizado_em, atualizado_por)
        VALUES (@id, @ufs, @bus, @vend, NOW(), @por)
        ON CONFLICT (id_user) DO UPDATE SET ufs = EXCLUDED.ufs, bus = EXCLUDED.bus,
          vendedores = EXCLUDED.vendedores, atualizado_em = NOW(), atualizado_por = EXCLUDED.atualizado_por`,
        { id: idUser, ufs: novo.ufs.join(','), bus: novo.bus.join(','), vend: novo.vendedores.join(','), por: req.user[0].ID });
      Auditoria.registrar(app, {
        modulo: 'SAC', submodulo: 'KanbanPedidos', acao: 'REGIAO_USUARIO', severidade: 'AVISO', req,
        entidade: 'kanban_regional_usuario', entidadeId: String(idUser),
        descricao: `Definiu a região do Kanban de Pedidos de "${usr[0].nome}": ${novo.ufs.join(', ') || 'sem UF'}`,
        antes, depois: novo
      });
      return res.json({ ok: true });
    } catch (err) {
      if (err.status === 400) return res.status(400).json({ message: err.message });
      console.error('Erro sac/kanban-regional POST:', err);
      return res.status(500).json({ message: 'Não foi possível salvar a região do usuário.' });
    }
  }
});
