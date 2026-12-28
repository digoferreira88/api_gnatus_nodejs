// POST /chamados/detalhe/:id/mensagem (multipart: dados = { texto, interno, aguardar }, arquivos[])
const { rota, lerDados, lerArquivos, idDaRota } = require('./_rota');
const A = require('../../services/chamadoAcoes');

module.exports = (app) => rota(app, { verb: 'post', route: '/detalhe/:id/mensagem', comArquivos: true, handler: (req, _res, { Pg, ator }) => {
  const d = lerDados(req);
  return A.responder(Pg, { ator, id: idDaRota(req), texto: d.texto, interno: d.interno === true, aguardar: d.aguardar === true, arquivos: lerArquivos(req) });
} });
