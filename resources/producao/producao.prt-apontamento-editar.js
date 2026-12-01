// PATCH /producao/prt/apontamento/:id
// { colaboradorId?, inicioEm?, fimEm? (null = reabrir), qtProduzida? (null = igual à OP),
//   observacao?, cancelar?: true, motivo? , reativar?: true }
// Correção do gestor. Só altera os campos enviados. Tudo vai para o log (antes → depois).
// Perm 14005.

const { PERM_GESTOR, usuarioId, registrarLog, erro } = require('./_prt');

const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

// Texto do 409 quando a correção bate num índice único: OP + produto já ativa, ou
// (serviço, migration 157) a pessoa já tem o mesmo serviço em andamento.
async function msgConflito(Pg, a) {
  if (a.tipo !== 'servico') return 'Já existe outro apontamento ativo para esta OP + produto.';
  const s = await Pg.connectAndQuery(`SELECT nome FROM tab_prod_prt_servico WHERE id = @id`, { id: a.servico_id });
  return `Esta pessoa já tem ${s[0] ? s[0].nome : 'este serviço'} em andamento.`;
}

module.exports = (app) => ({
  verb: 'patch',
  route: '/prt/apontamento/:id',
  middlewares: [require('../../middlewares/requirePerm')(app)(PERM_GESTOR)],

  handler: async (req, res) => {
    const { Pg } = app.services;
    const uid = usuarioId(req);
    const id = Number(req.params.id);
    const b = req.body || {};
    if (!Number.isInteger(id)) return res.status(400).json({ message: 'Id inválido.' });
    try {
      const cur = await Pg.connectAndQuery(`SELECT * FROM tab_prod_prt_apontamento WHERE id = @id`, { id });
      if (!cur.length) return res.status(404).json({ message: 'Apontamento não encontrado.' });
      const a = cur[0];

      if (b.cancelar) {
        const motivo = String(b.motivo || '').trim();
        if (!motivo) return res.status(400).json({ message: 'Informe o motivo do cancelamento.' });
        await Pg.connectAndQuery(`
          UPDATE tab_prod_prt_apontamento SET cancelado = true, cancelado_motivo = @m, atualizado_por = @uid, atualizado_em = NOW()
           WHERE id = @id`, { id, m: motivo.slice(0, 500), uid });
        await registrarLog(Pg, id, 'cancelar', { cancelado: a.cancelado }, { cancelado: true, motivo }, uid);
        return res.json({ ok: true });
      }
      if (b.reativar) {
        try {
          await Pg.connectAndQuery(`
            UPDATE tab_prod_prt_apontamento SET cancelado = false, cancelado_motivo = NULL, atualizado_por = @uid, atualizado_em = NOW()
             WHERE id = @id`, { id, uid });
        } catch (e) {
          if (e.code === '23505') return res.status(409).json({ message: await msgConflito(Pg, a) });
          throw e;
        }
        await registrarLog(Pg, id, 'editar', { cancelado: true }, { cancelado: false }, uid);
        return res.json({ ok: true });
      }

      const novo = {
        colaborador_id: a.colaborador_id, inicio_em: a.inicio_em, fim_em: a.fim_em,
        qt_produzida: a.qt_produzida, observacao: a.observacao
      };
      if (has(b, 'colaboradorId')) novo.colaborador_id = b.colaboradorId ? Number(b.colaboradorId) : null;
      for (const [k, col] of [['inicioEm', 'inicio_em'], ['fimEm', 'fim_em']]) {
        if (!has(b, k)) continue;
        if (b[k] == null || b[k] === '') { novo[col] = null; continue; }
        const d = new Date(b[k]);
        if (Number.isNaN(d.getTime())) return res.status(400).json({ message: `Data inválida em ${k}.` });
        novo[col] = d;
      }
      if (has(b, 'qtProduzida')) {
        const q = b.qtProduzida === '' || b.qtProduzida == null ? null : Number(String(b.qtProduzida).replace(',', '.'));
        if (q != null && !(q > 0)) return res.status(400).json({ message: 'Quantidade produzida inválida.' });
        novo.qt_produzida = q != null && Number(a.qt_op) === q ? null : q;
      }
      if (has(b, 'observacao')) novo.observacao = b.observacao ? String(b.observacao).trim().slice(0, 1000) : null;

      if (!novo.inicio_em) return res.status(400).json({ message: 'Início é obrigatório.' });
      if (novo.fim_em && new Date(novo.fim_em) < new Date(novo.inicio_em)) return res.status(400).json({ message: 'Fim anterior ao início.' });

      try {
        await Pg.connectAndQuery(`
          UPDATE tab_prod_prt_apontamento
             SET colaborador_id = @cid, inicio_em = @ini, fim_em = @fim, qt_produzida = @qt, observacao = @obs,
                 atualizado_por = @uid, atualizado_em = NOW()
           WHERE id = @id`,
        { id, cid: novo.colaborador_id, ini: novo.inicio_em, fim: novo.fim_em, qt: novo.qt_produzida, obs: novo.observacao, uid });
      } catch (e) {
        // reabrir (fim vazio) ou trocar a pessoa de um serviço que ela já tem aberto
        if (e.code === '23505') return res.status(409).json({ message: await msgConflito(Pg, a) });
        throw e;
      }
      const antes = {
        colaborador_id: a.colaborador_id, inicio_em: a.inicio_em, fim_em: a.fim_em,
        qt_produzida: a.qt_produzida, observacao: a.observacao
      };
      await registrarLog(Pg, id, 'editar', antes, novo, uid);
      return res.json({ ok: true });
    } catch (err) { return erro(res, err, 'prt-apontamento-editar'); }
  }
});
