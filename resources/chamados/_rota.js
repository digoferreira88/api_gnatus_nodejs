// Base das rotas de chamados (o "_" tira este arquivo do carregador): acesso, upload,
// erros e limpeza dos arquivos quando a ação não vai adiante.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const multer = require('multer');
const Auditoria = require('../../services/auditoria');

const RAIZ = process.env.UPLOAD_DIR || path.join(__dirname, '..', '..', 'uploads');
const MAX_MB = 15;
const MAX_ARQUIVOS = 5;
// O tipo servido depois vem daqui, pela extensão, e nunca do que o navegador informou.
const MIMES = {
  '.pdf': 'application/pdf', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.txt': 'text/plain; charset=utf-8',
  '.doc': 'application/msword', '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel', '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
};
const extensao = (nome) => path.extname(nome).toLowerCase();

const upload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => {
      const dir = path.join(RAIZ, 'chamados', String(new Date().getFullYear()));
      fs.mkdir(dir, { recursive: true }, err => cb(err, dir));
    },
    filename: (_req, file, cb) => cb(null, crypto.randomUUID() + extensao(file.originalname))
  }),
  limits: { fileSize: MAX_MB * 1024 * 1024, files: MAX_ARQUIVOS, fieldSize: 1024 * 1024 },
  fileFilter: (_req, file, cb) => (Object.hasOwn(MIMES, extensao(file.originalname)) ? cb(null, true)
    : cb(Object.assign(new Error('Tipo de arquivo não aceito. Use PDF, imagem (PNG, JPG, WEBP), Word, Excel ou TXT.'), { status: 400 })))
}).array('arquivos', MAX_ARQUIVOS);

const ERROS_UPLOAD = {
  LIMIT_FILE_SIZE: `Cada arquivo pode ter até ${MAX_MB} MB.`,
  LIMIT_FILE_COUNT: `Envie até ${MAX_ARQUIVOS} arquivos por vez.`,
  LIMIT_UNEXPECTED_FILE: `Envie até ${MAX_ARQUIVOS} arquivos por vez.`
};
const receber = (req, res, next) => upload(req, res, (err) => {
  if (!err) return next();
  if (!err.status && !err.code) console.error('[chamados] upload:', err.message);
  return res.status(400).json({ message: ERROS_UPLOAD[err.code] || (err.status ? err.message : 'Não foi possível receber os arquivos.') });
});

function lerDados(req) {
  try {
    const d = JSON.parse(req.body.dados);
    if (d && typeof d === 'object') return d;
  } catch { /* cai no erro abaixo */ }
  throw Object.assign(new Error('Dados inválidos.'), { status: 400 });
}
// O multer entrega o nome em latin1; o navegador mandou em UTF-8.
const lerArquivos = (req) => (req.files || []).map(f => ({
  nome: path.basename(Buffer.from(f.originalname, 'latin1').toString('utf8')).replace(/[\u0000-\u001f]/g, '').slice(-200),
  caminho: path.relative(RAIZ, f.path).replace(/\\/g, '/'), mime: MIMES[extensao(f.originalname)], tamanho: f.size
}));
const apagarArquivos = (req) => Promise.all((req.files || []).map(f => fs.promises.unlink(f.path).catch(() => {})));

// Id fora do int4 é "não encontrado", não erro de banco.
function idDaRota(req) {
  const id = Number(req.params.id);
  if (!/^\d+$/.test(req.params.id) || id < 1 || id > 2147483647) throw Object.assign(new Error('Não encontrado.'), { status: 404 });
  return id;
}

function rota(app, { verb = 'get', route, ti = false, comArquivos = false, handler }) {
  const middlewares = [require('../../middlewares/chamadoAcesso')(app)];
  if (ti) middlewares.push((req, res, next) => (req.chamados.atendeTI ? next() : res.status(403).json({ message: 'Acesso exclusivo da TI.' })));
  if (comArquivos) middlewares.push(receber);
  return { verb, route, middlewares, handler: async (req, res) => {
    try {
      const r = await handler(req, res, { Pg: app.services.Pg, ator: req.chamados });
      if (r !== undefined) res.json(r);
    } catch (e) {
      // Classe 22 do Postgres: dado que ele não aceita (caractere nulo, número fora da faixa).
      const err = !e.status && /^22/.test(e.code || '') ? Object.assign(new Error('Dados inválidos.'), { status: 400 }) : e;
      if (comArquivos) await apagarArquivos(req);
      if (!err.status) console.error(`[chamados] ${verb} ${route}:`, err);
      if (!res.headersSent) res.status(err.status || 500).json({ message: err.status ? err.message : 'Erro interno. Tente de novo.' });
    }
  } };
}

const auditar = (app, req, acao, entidadeId, descricao, meta) => Auditoria.registrar(app, {
  modulo: 'Tecnologia', submodulo: 'Chamados', acao, severidade: 'INFO', req, entidade: 'chamado_ti', entidadeId: String(entidadeId), descricao, meta });

module.exports = { rota, RAIZ, lerDados, lerArquivos, apagarArquivos, idDaRota, auditar };
