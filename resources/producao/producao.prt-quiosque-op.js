// GET /producao/prt/quiosque/op/:num
// Quiosque: a colaboradora digita o número da OP; devolve os produtos da OP no
// Protheus (SC2010, sequência 001), se cada um tem tempo padrão e se já foi apontado.
// Perm 14004/14005.

const { P, PERM_QUIOSQUE, linhasDaOp, erro } = require('./_prt');

module.exports = (app) => ({
  verb: 'get',
  route: '/prt/quiosque/op/:num',
  middlewares: [require('../../middlewares/requirePerm')(app)(PERM_QUIOSQUE)],

  handler: async (req, res) => {
    const { Pg, Protheus } = app.services;
    const num = P.numOp(req.params.num);
    if (!/^[0-9A-Za-z]{1,6}$/.test(num)) return res.status(400).json({ message: 'Número de OP inválido.' });
    try {
      const linhas = await linhasDaOp(Protheus, num);
      if (!linhas.length) return res.status(404).json({ message: `OP ${num} não encontrada no Protheus.` });

      const produtos = [...new Set(linhas.map((l) => String(l.produto).trim()))];
      const pp = {};
      const ph = produtos.map((p, i) => { pp[`p${i}`] = p; return `@p${i}`; }).join(',');
      const tempos = await Pg.connectAndQuery(
        `SELECT produto_codigo, tempo_total_seg / qtde_base AS unit FROM tab_prod_prt_tempo_padrao WHERE produto_codigo IN (${ph})`, pp);
      const tMap = new Map(tempos.map((t) => [t.produto_codigo, Number(t.unit)]));
      const ja = await Pg.connectAndQuery(`
        SELECT a.id, a.produto_codigo, a.inicio_em, a.fim_em, c.nome AS colaborador_nome
          FROM tab_prod_prt_apontamento a
          LEFT JOIN tab_prod_prt_colaborador c ON c.id = a.colaborador_id
         WHERE a.op_filial = '01' AND a.op_protheus = @num AND NOT a.cancelado`, { num });
      const jaMap = new Map(ja.map((a) => [a.produto_codigo, a]));

      return res.json({
        op: num,
        itens: linhas.map((l) => {
          const prod = String(l.produto).trim();
          const ap = jaMap.get(prod);
          const unit = tMap.get(prod);
          return {
            item: l.item, produto: prod, descricao: l.descricao || '',
            quantidade: Number(l.quant || 0), ja_produzido: Number(l.quje || 0),
            encerrada_protheus: !!String(l.datrf || '').trim(),
            tem_tempo_padrao: unit != null,
            tempo_padrao_seg: unit != null ? unit * Number(l.quant || 0) : null,
            apontamento: ap ? {
              id: ap.id, colaborador_nome: ap.colaborador_nome,
              situacao: ap.fim_em ? 'encerrado' : 'em_andamento', inicio_em: ap.inicio_em, fim_em: ap.fim_em
            } : null
          };
        })
      });
    } catch (err) { return erro(res, err, 'prt-quiosque-op'); }
  }
});
