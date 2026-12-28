// POST /chamados/detalhe/:id/mensagem (multipart: dados = { texto, interno, aguardar }, arquivos[])
const { rota, lerDados, lerArquivos, idDaRota, auditar } = require('./_rota');
const A = require('../../services/chamadoAcoes');

module.exports = (app) => rota(app, { verb: 'post', route: '/detalhe/:id/mensagem', comArquivos: true, handler: async (req, _res, { Pg, ator }) => {
  const d = lerDados(req);
  const id = idDaRota(req);
  const interno = d.interno === true;
  const aguardar = d.aguardar === true;
  const r = await A.responder(Pg, { ator, id, texto: d.texto, interno, aguardar, arquivos: lerArquivos(req) });
  if (ator.atendeTI && aguardar && !interno) auditar(app, req, 'AGUARDAR', id, `Chamado ${id}: resposta e espera do usuário`);
  return r;
} });
