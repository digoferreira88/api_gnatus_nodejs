// POST /chamados/abrir (multipart: dados = JSON, arquivos[]) — abre um chamado.
const { rota, lerDados, lerArquivos, apagarArquivos, auditar } = require('./_rota');
const A = require('../../services/chamadoAcoes');

module.exports = (app) => rota(app, { verb: 'post', route: '/abrir', comArquivos: true, handler: async (req, _res, { Pg, ator }) => {
  const d = lerDados(req);
  const r = await A.abrir(Pg, { ator, arquivos: lerArquivos(req), envioId: d.envioId, solicitanteId: d.solicitanteId, tipo: d.tipo,
    titulo: d.titulo, descricao: d.descricao, bloqueia: d.bloqueia, setor: d.setor, respostas: d.respostas });
  if (r.repetido) await apagarArquivos(req);
  else if (d.solicitanteId && Number(d.solicitanteId) !== ator.id) auditar(app, req, 'ABRIR_EM_NOME', r.id, `Abriu o chamado ${r.id} em nome de outro usuário`);
  return { id: r.id };
} });
