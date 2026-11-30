// POST /producao/prt/quiosque/desfazer/:id   { colaboradorId }
// Quiosque: "iniciei a OP errada". A própria colaboradora cancela um início feito há
// no máximo 15 minutos e ainda não encerrado. Depois disso, só o gestor corrige.
// Perm 14004/14005.

const { PERM_QUIOSQUE, usuarioId, registrarLog, erro } = require('./_prt');
const JANELA_MIN = 15;

module.exports = (app) => ({
  verb: 'post',
  route: '/prt/quiosque/desfazer/:id',
  middlewares: [require('../../middlewares/requirePerm')(app)(PERM_QUIOSQUE)],

  handler: async (req, res) => {
    const { Pg } = app.services;
    const uid = usuarioId(req);
    const id = Number(req.params.id);
    const colaboradorId = Number(req.body?.colaboradorId);
    if (!Number.isInteger(id) || !Number.isInteger(colaboradorId)) return res.status(400).json({ message: 'Parâmetros inválidos.' });
    try {
      const up = await Pg.connectAndQuery(`
        UPDATE tab_prod_prt_apontamento
           SET cancelado = true, cancelado_motivo = 'Início desfeito pela colaboradora no quiosque',
               atualizado_por = @uid, atualizado_em = NOW()
         WHERE id = @id AND colaborador_id = @cid AND fim_em IS NULL AND NOT cancelado
           AND inicio_em >= NOW() - (@min::int * INTERVAL '1 minute')
         RETURNING id`, { id, cid: colaboradorId, uid, min: JANELA_MIN });
      if (!up.length) return res.status(409).json({ message: `Só dá para desfazer nos primeiros ${JANELA_MIN} minutos. Fale com o líder.` });
      await registrarLog(Pg, id, 'cancelar', null, { motivo: 'desfeito no quiosque' }, uid);
      return res.json({ ok: true, janela_min: JANELA_MIN });
    } catch (err) { return erro(res, err, 'prt-quiosque-desfazer'); }
  }
});
