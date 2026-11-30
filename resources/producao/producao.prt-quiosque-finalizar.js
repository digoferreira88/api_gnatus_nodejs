// POST /producao/prt/quiosque/finalizar/:id   { colaboradorId, qtProduzida?, observacao? }
// Quiosque: a colaboradora encerra a OP dela. Hora do SERVIDOR. Quantidade produzida
// vazia (ou igual à da OP) = a da OP. Só encerra OP da própria colaboradora.
// Perm 14004/14005.

const { PERM_QUIOSQUE, usuarioId, registrarLog, erro } = require('./_prt');

module.exports = (app) => ({
  verb: 'post',
  route: '/prt/quiosque/finalizar/:id',
  middlewares: [require('../../middlewares/requirePerm')(app)(PERM_QUIOSQUE)],

  handler: async (req, res) => {
    const { Pg } = app.services;
    const uid = usuarioId(req);
    const id = Number(req.params.id);
    const colaboradorId = Number(req.body?.colaboradorId);
    const qtRaw = req.body?.qtProduzida;
    const qt = qtRaw === '' || qtRaw == null ? null : Number(String(qtRaw).replace(',', '.'));
    const obs = req.body?.observacao ? String(req.body.observacao).trim().slice(0, 1000) : null;
    if (!Number.isInteger(id) || !Number.isInteger(colaboradorId)) return res.status(400).json({ message: 'Parâmetros inválidos.' });
    if (qt != null && !(Number.isFinite(qt) && qt > 0)) return res.status(400).json({ message: 'Quantidade produzida inválida.' });
    try {
      const up = await Pg.connectAndQuery(`
        UPDATE tab_prod_prt_apontamento
           SET fim_em = NOW(),
               qt_produzida = CASE WHEN @qt::numeric IS NULL OR @qt::numeric = qt_op THEN NULL ELSE @qt::numeric END,
               observacao = COALESCE(@obs::text, observacao),
               atualizado_por = @uid, atualizado_em = NOW()
         WHERE id = @id AND colaborador_id = @cid AND fim_em IS NULL AND inicio_em IS NOT NULL AND NOT cancelado
         RETURNING id, fim_em`,
      { id, cid: colaboradorId, qt, obs, uid });
      if (!up.length) return res.status(409).json({ message: 'Esta OP não está em andamento com você (já foi encerrada ou é de outra pessoa).' });
      await registrarLog(Pg, id, 'finalizar', null, { qtProduzida: qt, observacao: obs }, uid);
      return res.json({ ok: true, id, fim_em: up[0].fim_em });
    } catch (err) { return erro(res, err, 'prt-quiosque-finalizar'); }
  }
});
