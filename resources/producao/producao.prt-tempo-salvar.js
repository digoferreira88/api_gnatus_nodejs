// PUT /producao/prt/tempo/:produto   { tempoTotalSeg, qtdeBase, qtdeFuncionarios? }
// Cria/atualiza o tempo padrão de um produto: "tempoTotalSeg para qtdeBase unidades".
// A descrição vem da SB1010. Muda a eficiência de TODO o histórico do produto (o padrão
// não é congelado no apontamento — igual à planilha). Perm 14005.

const { P, PERM_GESTOR, usuarioId, erro } = require('./_prt');

module.exports = (app) => ({
  verb: 'put',
  route: '/prt/tempo/:produto',
  middlewares: [require('../../middlewares/requirePerm')(app)(PERM_GESTOR)],

  handler: async (req, res) => {
    const { Pg, Protheus } = app.services;
    const uid = usuarioId(req);
    const produto = P.codProduto(req.params.produto);
    const total = Number(req.body?.tempoTotalSeg);
    const base = Number(req.body?.qtdeBase || 1);
    const func = req.body?.qtdeFuncionarios ? Number(req.body.qtdeFuncionarios) : null;
    if (!produto || produto.length > 20) return res.status(400).json({ message: 'Produto inválido.' });
    if (!(total > 0) || !(base > 0)) return res.status(400).json({ message: 'Informe tempo e quantidade maiores que zero.' });
    try {
      const sb1 = await Protheus.connectAndQuery(
        `SELECT TOP 1 RTRIM(B1_DESC) descricao FROM SB1010 WITH (NOLOCK) WHERE RTRIM(B1_COD) = @p AND D_E_L_E_T_ <> '*'`, { p: produto });
      if (!sb1.length) return res.status(404).json({ message: `Produto ${produto} não existe no Protheus.` });
      await Pg.connectAndQuery(`
        INSERT INTO tab_prod_prt_tempo_padrao (produto_codigo, produto_descricao, tempo_total_seg, qtde_base, qtde_funcionarios, atualizado_por, atualizado_em)
        VALUES (@p, @d, @t, @b, @f, @uid, NOW())
        ON CONFLICT (produto_codigo) DO UPDATE
           SET produto_descricao = EXCLUDED.produto_descricao, tempo_total_seg = EXCLUDED.tempo_total_seg,
               qtde_base = EXCLUDED.qtde_base, qtde_funcionarios = EXCLUDED.qtde_funcionarios,
               atualizado_por = EXCLUDED.atualizado_por, atualizado_em = NOW()`,
      { p: produto, d: sb1[0].descricao, t: total, b: base, f: func, uid });
      return res.json({ ok: true, produto_codigo: produto, produto_descricao: sb1[0].descricao });
    } catch (err) { return erro(res, err, 'prt-tempo-salvar'); }
  }
});
