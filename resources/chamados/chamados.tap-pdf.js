// GET /chamados/detalhe/:id/tap/pdf?versao=0 — o termo em PDF, com o mesmo acesso da leitura.
const { rota, idDaRota } = require('./_rota');
const Tap = require('../../services/tapConsulta');
const { gerarPdf } = require('../../services/tapPdf');

module.exports = (app) => rota(app, { route: '/detalhe/:id/tap/pdf', handler: async (req, res, { Pg, ator }) => {
  const t = await Tap.ler(Pg, { ator, chamadoId: idDaRota(req), versao: req.query.versao });
  const pdf = await gerarPdf(t);
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `inline; filename="${t.codigo}-v${t.versao}.pdf"`);
  res.setHeader('Cache-Control', 'private, no-store');
  res.end(pdf);
} });
