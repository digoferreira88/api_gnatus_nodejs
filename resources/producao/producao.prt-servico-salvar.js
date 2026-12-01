// POST /producao/prt/servico   { id?, nome, unidade, tempoTotalSeg: number|null, qtdeBase, ativo? }
// Cria (sem id) ou atualiza (com id) um serviço sem OP (migration 157).
//   • unidade no PLURAL ("caixas"): o quiosque pergunta "Quantas caixas você fez?"
//   • tempoTotalSeg null = serviço só de horas (sem eficiência, sem alerta)
//   • padrão = "tempoTotalSeg para qtdeBase unidades", igual ao dos produtos; mudar o padrão
//     recalcula o histórico do serviço (não é congelado no apontamento)
//   • não há exclusão: serviço com histórico se DESATIVA (some do quiosque, fica no painel)
// Perm 14005.

const { PERM_GESTOR, usuarioId, erro } = require('./_prt');

module.exports = (app) => ({
  verb: 'post',
  route: '/prt/servico',
  middlewares: [require('../../middlewares/requirePerm')(app)(PERM_GESTOR)],

  handler: async (req, res) => {
    const { Pg } = app.services;
    const uid = usuarioId(req);
    const b = req.body || {};
    const id = b.id == null || b.id === '' ? null : Number(b.id);
    const nome = String(b.nome || '').trim().replace(/\s+/g, ' ');
    const unidade = String(b.unidade || '').trim().replace(/\s+/g, ' ');
    const total = b.tempoTotalSeg == null || b.tempoTotalSeg === '' ? null : Number(b.tempoTotalSeg);
    const base = b.qtdeBase == null || b.qtdeBase === '' ? 1 : Number(b.qtdeBase);
    const ativo = b.ativo === undefined || b.ativo === null ? null : !!b.ativo;

    if (id != null && !Number.isInteger(id)) return res.status(400).json({ message: 'Serviço inválido.' });
    if (!nome || nome.length > 80) return res.status(400).json({ message: 'Informe o nome do serviço (até 80 caracteres).' });
    if (!unidade || unidade.length > 30) return res.status(400).json({ message: 'Informe a unidade no plural (até 30 caracteres) — ex.: caixas.' });
    if (total != null && !(total > 0)) return res.status(400).json({ message: 'O tempo padrão deve ser maior que zero (ou vazio, para serviço só de horas).' });
    if (!(base > 0)) return res.status(400).json({ message: 'A quantidade base deve ser maior que zero.' });

    try {
      let r;
      try {
        r = id == null
          ? await Pg.connectAndQuery(`
              INSERT INTO tab_prod_prt_servico (nome, unidade, tempo_total_seg, qtde_base, ativo, atualizado_por, atualizado_em)
              VALUES (@nome, @unidade, @total, @base, COALESCE(@ativo::boolean, true), @uid, NOW())
              RETURNING id`,
            { nome, unidade, total, base, ativo, uid })
          : await Pg.connectAndQuery(`
              UPDATE tab_prod_prt_servico
                 SET nome = @nome, unidade = @unidade, tempo_total_seg = @total, qtde_base = @base,
                     ativo = COALESCE(@ativo::boolean, ativo), atualizado_por = @uid, atualizado_em = NOW()
               WHERE id = @id
               RETURNING id`,
            { id, nome, unidade, total, base, ativo, uid });
      } catch (e) {
        if (e.code === '23505') return res.status(409).json({ message: 'Já existe um serviço com esse nome.' });
        throw e;
      }
      if (!r.length) return res.status(404).json({ message: 'Serviço não encontrado.' });
      return res.json({ ok: true, id: r[0].id });
    } catch (err) { return erro(res, err, 'prt-servico-salvar'); }
  }
});
