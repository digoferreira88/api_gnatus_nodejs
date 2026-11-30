// PUT /producao/prt/param   { tolerancia, alertaPct, limiteDias }
// Parâmetros da classificação (frações: 0.10 = 10%). Perm 14005.

const { PERM_GESTOR, usuarioId, carregarParam, erro } = require('./_prt');

module.exports = (app) => ({
  verb: 'put',
  route: '/prt/param',
  middlewares: [require('../../middlewares/requirePerm')(app)(PERM_GESTOR)],

  handler: async (req, res) => {
    const { Pg } = app.services;
    const tol = Number(req.body?.tolerancia);
    const alerta = Number(req.body?.alertaPct);
    const dias = Number(req.body?.limiteDias);
    if (!(tol >= 0 && tol < 1)) return res.status(400).json({ message: 'Tolerância deve ficar entre 0% e 99%.' });
    if (!(alerta > 0 && alerta <= 1)) return res.status(400).json({ message: 'Alerta deve ficar entre 1% e 100%.' });
    if (!(dias >= 1 && dias <= 365)) return res.status(400).json({ message: 'Limite deve ficar entre 1 e 365 dias.' });
    try {
      await Pg.connectAndQuery(`
        UPDATE tab_prod_prt_param SET tolerancia = @t, alerta_pct = @a, limite_dias = @d,
               atualizado_por = @uid, atualizado_em = NOW() WHERE id = 1`,
      { t: tol, a: alerta, d: dias, uid: usuarioId(req) });
      return res.json({ ok: true, param: await carregarParam(Pg) });
    } catch (err) { return erro(res, err, 'prt-param-salvar'); }
  }
});
