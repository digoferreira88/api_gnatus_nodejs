// GET /producao/prt/tempos
// Cadastro de tempo padrão por produto (aba "TEMPO D PRODUCAO P CADA PRODUTO" da planilha)
// + quantas OPs encerradas cada produto tem e a eficiência mediana delas SEM o teto de 100%
// (eficiencia_bruta) — produto com eficiência muito alta ou muito baixa em todas as OPs =
// tempo padrão a revisar. E o tempo sugerido (sugerirTempoPadrao: P25 do tempo real por
// unidade, mínimo 3 OPs), inclusive para produto apontado que ainda não tem tempo padrão.
// Perm 14005.

const { P, PERM_GESTOR, carregarParam, carregarApontamentos, calcular, erro } = require('./_prt');

module.exports = (app) => ({
  verb: 'get',
  route: '/prt/tempos',
  middlewares: [require('../../middlewares/requirePerm')(app)(PERM_GESTOR)],

  handler: async (req, res) => {
    const { Pg } = app.services;
    try {
      const tempos = await Pg.connectAndQuery(`
        SELECT t.produto_codigo, t.produto_descricao, t.tempo_total_seg, t.qtde_base, t.qtde_funcionarios,
               t.atualizado_em, u.nome AS atualizado_por
          FROM tab_prod_prt_tempo_padrao t
          LEFT JOIN tab_intranet_usr u ON u.id = t.atualizado_por
         ORDER BY t.produto_descricao, t.produto_codigo`, {});
      const param = await carregarParam(Pg);
      // Só OP: serviço (migration 157) não tem produto e tem cadastro próprio (/prt/servicos).
      const linhas = calcular(await carregarApontamentos(Pg, { tipo: P.TIPO.OP }), param);
      const porProd = new Map();
      for (const l of linhas) {
        if (!porProd.has(l.produto_codigo)) porProd.set(l.produto_codigo, { ops: 0, efs: [], linhas: [], descricao: l.produto_descricao });
        const p = porProd.get(l.produto_codigo);
        p.linhas.push(l);
        if (l.calc.status === P.STATUS.ENCERRADO) p.ops += 1;
        if (l.calc.valido) p.efs.push(l.calc.eficiencia_bruta);
      }
      // { ops_plausiveis, real_unit_mediano, melhor_unit, sugestao_unit } — segundos por unidade.
      const sugestao = (p) => {
        const s = P.sugerirTempoPadrao(p ? p.linhas : [], param);
        return { ops_plausiveis: s.ops, real_unit_mediano: s.real_unit_mediano, melhor_unit: s.melhor_unit, sugestao_unit: s.sugestao_unit };
      };
      const cadastrados = new Set(tempos.map((t) => t.produto_codigo));
      return res.json({
        tempos: tempos.map((t) => {
          const p = porProd.get(t.produto_codigo);
          return {
            produto_codigo: t.produto_codigo, produto_descricao: t.produto_descricao,
            tempo_total_seg: Number(t.tempo_total_seg), qtde_base: Number(t.qtde_base),
            qtde_funcionarios: t.qtde_funcionarios,
            tempo_unit_seg: Number(t.tempo_total_seg) / Number(t.qtde_base),
            atualizado_em: t.atualizado_em, atualizado_por: t.atualizado_por,
            ops: p ? p.ops : 0, eficiencia_mediana: p ? P.mediana(p.efs) : null,
            ...sugestao(p)
          };
        }),
        // Produtos já apontados que não têm tempo padrão — ficam fora da eficiência.
        sem_tempo: [...porProd.entries()]
          .filter(([cod]) => !cadastrados.has(cod))
          .map(([cod, p]) => ({ produto_codigo: cod, produto_descricao: p.descricao, ops: p.ops, ...sugestao(p) }))
      });
    } catch (err) { return erro(res, err, 'prt-tempos'); }
  }
});
