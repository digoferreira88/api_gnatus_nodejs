// POST /producao/prt/apontamento
// { op, produto, colaboradorId, inicioEm, fimEm?, qtProduzida?, observacao? }   (OP)
// { servicoId, colaboradorId, inicioEm, fimEm?, qtProduzida?, observacao? }     (serviço sem OP)
// O gestor lança um apontamento à mão (ex.: a colaboradora esqueceu de iniciar no
// quiosque). Datas em ISO. A OP/produto é conferida no Protheus; o serviço pode estar
// desativado (lançamento retroativo). Perm 14005.

const { P, PERM_GESTOR, usuarioId, registrarLog, linhasDaOp, erro } = require('./_prt');

const dataOuNull = (v) => {
  if (v == null || v === '') return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? undefined : d;
};

module.exports = (app) => ({
  verb: 'post',
  route: '/prt/apontamento',
  middlewares: [require('../../middlewares/requirePerm')(app)(PERM_GESTOR)],

  handler: async (req, res) => {
    const { Pg, Protheus } = app.services;
    const uid = usuarioId(req);
    const b = req.body || {};
    const op = P.numOp(b.op);
    const produto = String(b.produto || '').trim();
    const colaboradorId = Number(b.colaboradorId);
    const ini = dataOuNull(b.inicioEm);
    const fim = dataOuNull(b.fimEm);
    const qt = b.qtProduzida === '' || b.qtProduzida == null ? null : Number(String(b.qtProduzida).replace(',', '.'));
    const servicoId = b.servicoId == null || b.servicoId === '' ? null : Number(b.servicoId);
    if (!Number.isInteger(colaboradorId) || (servicoId == null && (!op || !produto))) {
      return res.status(400).json({ message: 'Informe a OP e o produto (ou o serviço) e o colaborador.' });
    }
    if (servicoId != null && !Number.isInteger(servicoId)) return res.status(400).json({ message: 'Serviço inválido.' });
    if (!ini || ini === undefined || fim === undefined) return res.status(400).json({ message: 'Data/hora de início (e fim, se houver) inválida.' });
    if (fim && fim < ini) return res.status(400).json({ message: 'Fim anterior ao início.' });
    if (ini > new Date(Date.now() + 5 * 60000)) return res.status(400).json({ message: 'Início no futuro.' });
    if (qt != null && !(qt > 0)) return res.status(400).json({ message: 'Quantidade produzida inválida.' });
    const obs = b.observacao ? String(b.observacao).trim().slice(0, 1000) : null;

    if (servicoId != null) {
      try {
        const s = await Pg.connectAndQuery(`SELECT id, nome FROM tab_prod_prt_servico WHERE id = @id`, { id: servicoId });
        if (!s.length) return res.status(404).json({ message: 'Serviço não encontrado.' });
        let ins;
        try {
          ins = await Pg.connectAndQuery(`
            INSERT INTO tab_prod_prt_apontamento
              (tipo, servico_id, qt_produzida, colaborador_id, inicio_em, fim_em, observacao, origem, criado_por, atualizado_por)
            VALUES ('servico', @sid, @qt, @cid, @ini, @fim, @obs, 'gestor', @uid, @uid)
            RETURNING id`,
          { sid: servicoId, qt, cid: colaboradorId, ini, fim, obs, uid });
        } catch (e) {
          if (e.code === '23505') return res.status(409).json({ message: `Esta pessoa já tem ${s[0].nome} em andamento.` });
          throw e;
        }
        await registrarLog(Pg, ins[0].id, 'criar', null, b, uid);
        return res.json({ ok: true, id: ins[0].id });
      } catch (err) { return erro(res, err, 'prt-apontamento-criar'); }
    }

    try {
      const linha = (await linhasDaOp(Protheus, op)).find((l) => String(l.produto).trim() === produto);
      if (!linha) return res.status(404).json({ message: `Produto ${produto} não está na OP ${op}.` });
      const qtOp = Number(linha.quant || 0);
      let ins;
      try {
        ins = await Pg.connectAndQuery(`
          INSERT INTO tab_prod_prt_apontamento
            (op_filial, op_protheus, op_item, produto_codigo, produto_descricao, qt_op, qt_produzida,
             colaborador_id, inicio_em, fim_em, observacao, origem, criado_por, atualizado_por)
          VALUES ('01', @op, @item, @prod, @desc, @qtop, @qt, @cid, @ini, @fim, @obs, 'gestor', @uid, @uid)
          RETURNING id`,
        {
          op, item: linha.item, prod: produto, desc: linha.descricao || '', qtop: qtOp,
          qt: qt != null && qt !== qtOp ? qt : null, cid: colaboradorId, ini, fim, obs, uid
        });
      } catch (e) {
        if (e.code === '23505') return res.status(409).json({ message: 'Esta OP + produto já tem apontamento. Corrija o existente.' });
        throw e;
      }
      await registrarLog(Pg, ins[0].id, 'criar', null, b, uid);
      return res.json({ ok: true, id: ins[0].id });
    } catch (err) { return erro(res, err, 'prt-apontamento-criar'); }
  }
});
