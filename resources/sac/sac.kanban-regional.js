// GET /sac/kanban-regional/:idUser — região, BUs e vendedores do gerente regional no
// Kanban de Pedidos (perm 6006). Administrado pela Gestão de Usuários (perm 1028).

const Escopo = require('../../services/kanbanEscopo');
const requirePerm = (app) => require('../../middlewares/requirePerm')(app)([1028]);
const trim = (v) => String(v || '').trim();

module.exports = (app) => ({
  verb: 'get',
  route: '/kanban-regional/:idUser',
  middlewares: [requirePerm(app)],

  handler: async (req, res) => {
    const { Protheus } = app.services;
    const idUser = Number(req.params.idUser);
    if (!Number.isInteger(idUser) || idUser <= 0) return res.status(400).json({ message: 'Usuário inválido.' });
    try {
      const [cadastro, bus] = await Promise.all([
        Escopo.lerCadastro(app, idUser),
        Protheus.connectAndQuery(`
          SELECT RTRIM(X5_CHAVE) codigo, RTRIM(X5_DESCRI) nome FROM SX5010 WITH (NOLOCK)
           WHERE X5_FILIAL = '  ' AND X5_TABELA = 'Z1' AND D_E_L_E_T_ <> '*' ORDER BY X5_DESCRI`, {})
      ]);
      return res.json({
        ...(cadastro || { ufs: [], bus: Escopo.BUS_PADRAO, vendedores: [] }),
        configurado: !!cadastro,
        opcoesBu: bus.map(b => ({ codigo: trim(b.codigo), nome: trim(b.nome) })).filter(b => b.codigo)
      });
    } catch (err) {
      console.error('Erro sac/kanban-regional GET:', err);
      return res.status(500).json({ message: 'Não foi possível carregar a região do usuário.' });
    }
  }
});
