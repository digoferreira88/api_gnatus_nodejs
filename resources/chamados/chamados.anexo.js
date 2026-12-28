// GET /chamados/anexo/:id — arquivo, conferindo a cada acesso se quem pede pode ver.
const fs = require('fs');
const path = require('path');
const { rota, RAIZ, idDaRota } = require('./_rota');
const C = require('../../services/chamadoConsulta');

module.exports = (app) => rota(app, { route: '/anexo/:id', handler: async (req, res, { Pg, ator }) => {
  const a = await C.anexo(Pg, { ator, id: idDaRota(req) });
  const arquivo = path.join(RAIZ, a.caminho);
  if (!fs.existsSync(arquivo)) throw Object.assign(new Error('Arquivo não encontrado no servidor.'), { status: 404 });
  const modo = /^(image\/|application\/pdf)/.test(a.mime) ? 'inline' : 'attachment';
  res.setHeader('Content-Type', a.mime);
  res.setHeader('Content-Disposition', `${modo}; filename*=UTF-8''${encodeURIComponent(a.nome)}`);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'private, no-store');
  fs.createReadStream(arquivo).on('error', () => res.destroy()).pipe(res);
} });
