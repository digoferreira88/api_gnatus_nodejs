// POST /producao/prt/quiosque/servico/iniciar   { colaboradorId, servicoId }
// Quiosque: a colaboradora inicia um serviço sem OP (embalagem etc. — migration 157).
// Hora do SERVIDOR. Várias pessoas podem estar no mesmo serviço; a mesma pessoa não abre
// o mesmo serviço duas vezes (índice único → 409). Serviço desativado não inicia.
// Perm 14004/14005.

const { PERM_QUIOSQUE, usuarioId, registrarLog, erro } = require('./_prt');

module.exports = (app) => ({
  verb: 'post',
  route: '/prt/quiosque/servico/iniciar',
  middlewares: [require('../../middlewares/requirePerm')(app)(PERM_QUIOSQUE)],

  handler: async (req, res) => {
    const { Pg } = app.services;
    const uid = usuarioId(req);
    const colaboradorId = Number(req.body?.colaboradorId);
    const servicoId = Number(req.body?.servicoId);
    if (!Number.isInteger(colaboradorId) || !Number.isInteger(servicoId)) {
      return res.status(400).json({ message: 'Informe colaborador e serviço.' });
    }
    try {
      const c = await Pg.connectAndQuery(`SELECT id FROM tab_prod_prt_colaborador WHERE id = @id AND ativo`, { id: colaboradorId });
      if (!c.length) return res.status(404).json({ message: 'Colaborador não encontrado ou inativo.' });
      const s = await Pg.connectAndQuery(`SELECT id, nome FROM tab_prod_prt_servico WHERE id = @id AND ativo`, { id: servicoId });
      if (!s.length) return res.status(404).json({ message: 'Serviço não encontrado ou desativado.' });

      let ins;
      try {
        ins = await Pg.connectAndQuery(`
          INSERT INTO tab_prod_prt_apontamento
            (tipo, servico_id, colaborador_id, inicio_em, origem, criado_por, atualizado_por)
          VALUES ('servico', @sid, @cid, NOW(), 'quiosque', @uid, @uid)
          RETURNING id, inicio_em`,
        { sid: servicoId, cid: colaboradorId, uid });
      } catch (e) {
        if (e.code === '23505') return res.status(409).json({ message: `Você já está com ${s[0].nome} em andamento.` });
        throw e;
      }
      await registrarLog(Pg, ins[0].id, 'iniciar', null, { colaboradorId, servicoId }, uid);
      return res.json({ ok: true, id: ins[0].id, inicio_em: ins[0].inicio_em });
    } catch (err) { return erro(res, err, 'prt-quiosque-servico-iniciar'); }
  }
});
