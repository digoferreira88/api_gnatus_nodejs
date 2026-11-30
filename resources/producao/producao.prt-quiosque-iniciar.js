// POST /producao/prt/quiosque/iniciar   { colaboradorId, op, produto }
// Quiosque: a colaboradora inicia a OP. A hora é a do SERVIDOR (não se digita).
// Os dados da OP vêm do Protheus nesta hora (não confia no que o navegador mandou).
// OP + produto já apontado (e não cancelado) → 409. Perm 14004/14005.

const { P, PERM_QUIOSQUE, usuarioId, registrarLog, linhasDaOp, erro } = require('./_prt');

module.exports = (app) => ({
  verb: 'post',
  route: '/prt/quiosque/iniciar',
  middlewares: [require('../../middlewares/requirePerm')(app)(PERM_QUIOSQUE)],

  handler: async (req, res) => {
    const { Pg, Protheus } = app.services;
    const uid = usuarioId(req);
    const colaboradorId = Number(req.body?.colaboradorId);
    const op = P.numOp(req.body?.op);
    const produto = String(req.body?.produto || '').trim();
    if (!Number.isInteger(colaboradorId) || !op || !produto) {
      return res.status(400).json({ message: 'Informe colaborador, OP e produto.' });
    }
    try {
      const c = await Pg.connectAndQuery(`SELECT id FROM tab_prod_prt_colaborador WHERE id = @id AND ativo`, { id: colaboradorId });
      if (!c.length) return res.status(404).json({ message: 'Colaborador não encontrado ou inativo.' });

      const linha = (await linhasDaOp(Protheus, op)).find((l) => String(l.produto).trim() === produto);
      if (!linha) return res.status(404).json({ message: `Produto ${produto} não está na OP ${op}.` });

      let ins;
      try {
        ins = await Pg.connectAndQuery(`
          INSERT INTO tab_prod_prt_apontamento
            (op_filial, op_protheus, op_item, produto_codigo, produto_descricao, qt_op,
             colaborador_id, inicio_em, origem, criado_por, atualizado_por)
          VALUES ('01', @op, @item, @prod, @desc, @qt, @cid, NOW(), 'quiosque', @uid, @uid)
          RETURNING id, inicio_em`,
        { op, item: linha.item, prod: produto, desc: linha.descricao || '', qt: Number(linha.quant || 0), cid: colaboradorId, uid });
      } catch (e) {
        if (e.code === '23505') {
          const ex = await Pg.connectAndQuery(`
            SELECT a.fim_em, c.nome FROM tab_prod_prt_apontamento a
              LEFT JOIN tab_prod_prt_colaborador c ON c.id = a.colaborador_id
             WHERE a.op_filial = '01' AND a.op_protheus = @op AND a.produto_codigo = @prod AND NOT a.cancelado`, { op, prod: produto });
          const quem = (ex[0] && ex[0].nome) || 'outra pessoa';
          return res.status(409).json({
            message: ex[0] && ex[0].fim_em
              ? `Esta OP já foi encerrada por ${quem}. Se está errado, fale com o líder.`
              : `Esta OP já está em andamento com ${quem}.`
          });
        }
        throw e;
      }
      await registrarLog(Pg, ins[0].id, 'iniciar', null, { colaboradorId, op, produto }, uid);
      return res.json({ ok: true, id: ins[0].id, inicio_em: ins[0].inicio_em });
    } catch (err) { return erro(res, err, 'prt-quiosque-iniciar'); }
  }
});
