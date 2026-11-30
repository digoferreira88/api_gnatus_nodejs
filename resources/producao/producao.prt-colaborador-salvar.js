// POST /producao/prt/colaborador   { id?, nome, cpf?, ativo? }
// Inclui (sem id) ou altera (com id) uma pessoa da equipe da bancada. Não se exclui:
// quem sai é inativado e some do quiosque, mas o histórico fica. Perm 14005.

const { PERM_GESTOR, erro } = require('./_prt');

module.exports = (app) => ({
  verb: 'post',
  route: '/prt/colaborador',
  middlewares: [require('../../middlewares/requirePerm')(app)(PERM_GESTOR)],

  handler: async (req, res) => {
    const { Pg } = app.services;
    const b = req.body || {};
    const id = b.id ? Number(b.id) : null;
    const nome = String(b.nome || '').trim().replace(/\s+/g, ' ').toUpperCase();
    const cpf = b.cpf ? String(b.cpf).replace(/\D/g, '').slice(0, 11) || null : null;
    const ativo = b.ativo === undefined ? true : !!b.ativo;
    if (nome.length < 3) return res.status(400).json({ message: 'Informe o nome.' });
    try {
      if (id) {
        const r = await Pg.connectAndQuery(`
          UPDATE tab_prod_prt_colaborador SET nome = @nome, cpf = @cpf, ativo = @ativo WHERE id = @id RETURNING id`,
        { id, nome, cpf, ativo });
        if (!r.length) return res.status(404).json({ message: 'Colaborador não encontrado.' });
        return res.json({ ok: true, id });
      }
      const r = await Pg.connectAndQuery(`
        INSERT INTO tab_prod_prt_colaborador (nome, cpf, ativo) VALUES (@nome, @cpf, @ativo) RETURNING id`, { nome, cpf, ativo });
      return res.json({ ok: true, id: r[0].id });
    } catch (err) {
      if (err.code === '23505') return res.status(409).json({ message: 'Já existe alguém com esse nome na equipe.' });
      return erro(res, err, 'prt-colaborador-salvar');
    }
  }
});
