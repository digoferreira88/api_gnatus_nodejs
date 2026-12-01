// POST /producao/prt/quiosque/finalizar/:id   { colaboradorId, qtProduzida?, observacao? }
// Quiosque: a colaboradora encerra a OP (ou o serviço) dela. Hora do SERVIDOR.
// OP: quantidade vazia (ou igual à da OP) = a da OP.
// Serviço (migration 157): a quantidade é a informada; obrigatória se o serviço tem tempo
// padrão. Serviço desativado depois de iniciado encerra normalmente.
// Só encerra o que é da própria colaboradora. Perm 14004/14005.

const { PERM_QUIOSQUE, usuarioId, registrarLog, erro } = require('./_prt');
const NAO_ESTA = 'Este apontamento não está em andamento com você (já foi encerrado ou é de outra pessoa).';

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
      const cur = await Pg.connectAndQuery(`
        SELECT a.tipo, s.unidade, s.tempo_total_seg
          FROM tab_prod_prt_apontamento a
          LEFT JOIN tab_prod_prt_servico s ON s.id = a.servico_id
         WHERE a.id = @id AND a.colaborador_id = @cid AND a.fim_em IS NULL AND a.inicio_em IS NOT NULL AND NOT a.cancelado`,
      { id, cid: colaboradorId });
      if (!cur.length) return res.status(409).json({ message: NAO_ESTA });
      if (cur[0].tipo === 'servico' && cur[0].tempo_total_seg != null && qt == null) {
        return res.status(400).json({ message: `Informe quantas ${cur[0].unidade} você fez.` });
      }
      const up = await Pg.connectAndQuery(`
        UPDATE tab_prod_prt_apontamento
           SET fim_em = NOW(),
               qt_produzida = CASE WHEN @qt::numeric IS NULL OR @qt::numeric = qt_op THEN NULL ELSE @qt::numeric END,
               observacao = COALESCE(@obs::text, observacao),
               atualizado_por = @uid, atualizado_em = NOW()
         WHERE id = @id AND colaborador_id = @cid AND fim_em IS NULL AND inicio_em IS NOT NULL AND NOT cancelado
         RETURNING id, fim_em`,
      { id, cid: colaboradorId, qt, obs, uid });
      if (!up.length) return res.status(409).json({ message: NAO_ESTA });
      await registrarLog(Pg, id, 'finalizar', null, { qtProduzida: qt, observacao: obs }, uid);
      return res.json({ ok: true, id, fim_em: up[0].fim_em });
    } catch (err) { return erro(res, err, 'prt-quiosque-finalizar'); }
  }
});
