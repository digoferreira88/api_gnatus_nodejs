// POST /chamados/detalhe/:id/tap/acao — { acao, dados }. Regras em services/tapAcoes.js.
const { rota, idDaRota, auditar } = require('./_rota');
const Tap = require('../../services/tapAcoes');

const ACOES = new Map([['enviar', Tap.enviarParaAnalise], ['devolver', Tap.devolver], ['assinatura', Tap.enviarParaAssinatura],
  ['assinar', Tap.assinar], ['retirar', Tap.retirar], ['retomar', Tap.retomar], ['nova-versao', Tap.novaVersao]]);

module.exports = (app) => rota(app, { verb: 'post', route: '/detalhe/:id/tap/acao', handler: async (req, _res, { Pg, ator }) => {
  const id = idDaRota(req);
  const { acao, dados } = req.body || {};
  if (!ACOES.has(acao)) throw Object.assign(new Error('Ação inválida.'), { status: 400 });
  await ACOES.get(acao)(Pg, { ...dados, ator, chamadoId: id });
  if (ator.atendeTI) auditar(app, req, `TAP_${acao.toUpperCase()}`, id, `Termo do chamado ${id}: ${acao}`, dados);
  return { ok: true };
} });
