// Acesso ao módulo de chamados de TI. Só token de usuário interno: franqueado e motorista
// têm ids de outras tabelas, que podem coincidir com os de tab_intranet_usr.
// Define req.chamados = { id, nome, atendeTI } (atendeTI = perm 1036 ou 0).
module.exports = (app) => async (req, res, next) => {
  try {
    const token = app.services.Jwt.verify(String(req.headers.authorization || '').split(' ')[1]);
    const u = req.user && req.user[0];
    if (!u || !token || token.type !== 'usuario') return res.status(403).json({ message: 'Acesso restrito a usuários da intranet.' });
    const { rows } = await app.services.Pg.pool.query(
      'SELECT 1 FROM tab_intranet_usr_permissoes WHERE id_user = $1 AND id_permissao IN (0, 1036) LIMIT 1', [u.id]);
    req.chamados = { id: u.id, nome: u.nome, atendeTI: rows.length > 0 };
    return next();
  } catch (err) {
    console.error('[chamados] acesso:', err.message);
    return res.status(500).json({ message: 'Erro ao validar o acesso.' });
  }
};
