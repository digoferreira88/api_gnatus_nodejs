// GET /producao/prt/servicos
// Cadastro de serviços sem OP (embalagem etc. — migration 157): unidade, tempo padrão
// OPCIONAL e ativo, + quantos apontamentos encerrados cada serviço tem e a eficiência
// mediana deles (serviço muito acima/abaixo de 100% = padrão a revisar). Perm 14005.

const { P, PERM_GESTOR, carregarParam, carregarApontamentos, calcular, erro } = require('./_prt');

module.exports = (app) => ({
  verb: 'get',
  route: '/prt/servicos',
  middlewares: [require('../../middlewares/requirePerm')(app)(PERM_GESTOR)],

  handler: async (req, res) => {
    const { Pg } = app.services;
    try {
      const rows = await Pg.connectAndQuery(`
        SELECT s.id, s.nome, s.unidade, s.tempo_total_seg, s.qtde_base, s.ativo, s.atualizado_em,
               u.nome AS atualizado_por
          FROM tab_prod_prt_servico s
          LEFT JOIN tab_intranet_usr u ON u.id = s.atualizado_por
         ORDER BY s.ativo DESC, s.nome`, {});
      const param = await carregarParam(Pg);
      const linhas = calcular(await carregarApontamentos(Pg, { tipo: P.TIPO.SERVICO }), param);
      const porServ = new Map();
      for (const l of linhas) {
        if (!porServ.has(l.servico_id)) porServ.set(l.servico_id, { encerrados: 0, efs: [] });
        const p = porServ.get(l.servico_id);
        if (l.calc.status === P.STATUS.ENCERRADO) p.encerrados += 1;
        if (l.calc.valido) p.efs.push(l.calc.eficiencia_bruta); // sem o teto: diagnóstico do padrão
      }
      return res.json({
        servicos: rows.map((s) => {
          const p = porServ.get(s.id);
          const total = s.tempo_total_seg == null ? null : Number(s.tempo_total_seg);
          const base = Number(s.qtde_base);
          return {
            id: s.id, nome: s.nome, unidade: s.unidade,
            tempo_total_seg: total, qtde_base: base, tempo_unit_seg: total == null ? null : total / base,
            ativo: s.ativo, atualizado_em: s.atualizado_em, atualizado_por: s.atualizado_por,
            apontamentos: p ? p.encerrados : 0, eficiencia_mediana: p ? P.mediana(p.efs) : null
          };
        })
      });
    } catch (err) { return erro(res, err, 'prt-servicos'); }
  }
});
