// services/validadorFiscal.js — Validador Fiscal da Reforma Tributária (IBS/CBS/IS).
//
// O cálculo é do Diego (validador-fiscal/web/carga.py, usado SEM alteração). Aqui fica o
// lado da intranet: rodar a carga num processo Python, responder os pedidos de leitura dela
// com SELECT no Protheus e guardar o resultado. Protocolo: validador-fiscal/ponte.py.
// Desenho: docs/superpowers/specs/2026-12-18-validador-fiscal-reforma-design.md
//
// SÓ LEITURA no Protheus. Como o texto do filtro vem de um arquivo mantido por outra pessoa,
// montarSql() aceita apenas comparações simples entre campos e valores; o resto é recusado.
//
// Os dados (nomes, CNPJ, valores) ficam em storage/validador-fiscal/, fora do git. Só são
// trocados quando a carga termina bem: falha nunca apaga o que a tela já mostrava.
//
// A trava de "uma carga por vez" vive na memória: vale porque a API roda com uma instância
// (pm2.config.js, WORKERS_API=1). Com mais de uma, precisa virar trava no Postgres.

const fs = require('fs');
const path = require('path');
const readline = require('readline');
const { spawn } = require('child_process');

const DIR_CODIGO = path.resolve(__dirname, '../validador-fiscal');
const LINHAS_POR_MENSAGEM = 2000;
const TEMPO_MAXIMO_MS = 20 * 60 * 1000;

const dirDados = () => process.env.VALIDADOR_FISCAL_DIR || path.resolve(__dirname, '../storage/validador-fiscal');
const arquivo = (nome) => path.join(dirDados(), nome);

// ---------------------------------------------------------------------------
// SQL
// ---------------------------------------------------------------------------
const RE_TABELA = /^[A-Z][A-Z0-9]{2}$/;
const RE_CAMPO = /^[A-Z][A-Z0-9]{1,2}_[A-Z0-9_]{1,10}$/;
const PALAVRAS_FILTRO = new Set(['AND', 'OR', 'NOT', 'IN', 'LIKE']);

// O filtro só pode ter campos, textos entre aspas, números, comparações e parênteses.
function filtroAceito(where) {
  const semTexto = where.replace(/'(?:[^']|'')*'/g, ' ');
  if (!/^[A-Z0-9_\s(),=<>.]*$/.test(semTexto)) return false;   // sobra de aspas, ; - * @ caem aqui
  let nivel = 0;
  for (const ch of semTexto) {
    if (ch === '(') nivel++;
    if (ch === ')' && --nivel < 0) return false;               // fecharia o parêntese do montarSql
  }
  if (nivel !== 0) return false;
  return (semTexto.match(/[A-Z_][A-Z0-9_]*/g) || []).every((p) => PALAVRAS_FILTRO.has(p) || RE_CAMPO.test(p));
}

function montarSql({ tabela, campos, where }) {
  if (!RE_TABELA.test(String(tabela))) throw new Error(`Leitura recusada: tabela "${tabela}" fora do padrão.`);
  if (!Array.isArray(campos) || !campos.length || !campos.every((c) => RE_CAMPO.test(String(c)))) {
    throw new Error(`Leitura recusada: campo fora do padrão em ${tabela}.`);
  }
  if (where && !filtroAceito(String(where))) throw new Error(`Leitura recusada: filtro não aceito em ${tabela}.`);
  return `SELECT ${campos.join(', ')} FROM ${tabela}010 WITH (NOLOCK) WHERE D_E_L_E_T_ = ' '${where ? ` AND (${where})` : ''}`;
}

// ---------------------------------------------------------------------------
// Arquivos da última carga
// ---------------------------------------------------------------------------
function gravarJson(nome, obj) {
  fs.mkdirSync(dirDados(), { recursive: true });
  const destino = arquivo(nome);
  fs.writeFileSync(`${destino}.tmp`, JSON.stringify(obj));
  fs.renameSync(`${destino}.tmp`, destino);
}

// Lê uma vez por carga. Só o mtime não basta: no Linux dois arquivos gravados no mesmo instante
// empatam, por isso entram também o tamanho e o inode. null = ainda não houve carga.
const cache = {};
function lerJson(nome, preparar) {
  const caminho = arquivo(nome);
  let st;
  try { st = fs.statSync(caminho); } catch { return null; }
  const versao = `${caminho}|${st.mtimeMs}|${st.size}|${st.ino}`;
  if (cache[nome] && cache[nome].versao === versao) return cache[nome].dados;
  let dados = JSON.parse(fs.readFileSync(caminho, 'utf8'));
  if (preparar) dados = preparar(dados);
  cache[nome] = { versao, dados };
  return dados;
}

const lerRetrato = () => lerJson('snapshot.json');
const caminhoRetrato = () => (fs.existsSync(arquivo('snapshot.json')) ? arquivo('snapshot.json') : null);

// ---------------------------------------------------------------------------
// Carga
// ---------------------------------------------------------------------------
let atual = null;   // { status } enquanto uma carga roda

// Programa, argumentos e ambiente. O Python recebe só o necessário: as senhas do .env não
// passam para ele (o docker não repassa o ambiente ao contêiner).
function comando() {
  const imagem = String(process.env.VALIDADOR_FISCAL_DOCKER || '').trim();
  if (imagem) {
    return ['docker', ['run', '--rm', '-i', '--network', 'none', '-e', 'TZ=<-03>3',
      '-v', `${DIR_CODIGO}:/app:ro`, imagem, 'python', '-I', '-B', '/app/ponte.py'], process.env];
  }
  return [process.env.VALIDADOR_FISCAL_PYTHON || 'python3', ['-I', '-B', path.join(DIR_CODIGO, 'ponte.py')],
    { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot || '', TZ: '<-03>3' }];
}

function status() {
  if (atual) return atual.status;
  let s = null;
  try { s = lerJson('status.json'); } catch { /* arquivo ilegível = sem status */ }
  if (!s) return { rodando: false, ok: null };
  if (s.rodando) {
    return { ...s, rodando: false, ok: false, erro: 'A sincronização foi interrompida porque a intranet reiniciou. Clique em Sincronizar agora.' };
  }
  return s;
}

async function responderLeitura(app, escrever, pedido) {
  let linhas;
  try {
    linhas = await app.services.Protheus.connectAndQuery(montarSql(pedido));
  } catch (err) {
    console.error(`[validador-fiscal] leitura de ${pedido.tabela} falhou:`, err.message);
    return escrever({ erro: err.message });
  }
  for (let i = 0; i < linhas.length; i += LINHAS_POR_MENSAGEM) {
    await escrever({ linhas: linhas.slice(i, i + LINHAS_POR_MENSAGEM).map((l) => pedido.campos.map((c) => l[c])) });
  }
  return escrever({ fim: true });
}

async function executar(app, ctx) {
  const [cmd, args, env] = comando();
  const filho = spawn(cmd, args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], env });
  const recebidos = {};
  let log = '';
  let motivo = '';

  const fim = new Promise((resolve) => {
    filho.on('error', (err) => { motivo = err.code === 'ENOENT' ? 'O Python não está disponível no servidor. Avise a TI.' : err.message; resolve(-1); });
    filho.on('close', resolve);
  });
  filho.stdin.on('error', () => { /* o filho saiu antes de ler tudo; o motivo vem do código de saída */ });
  filho.stderr.on('data', (d) => { log = (log + d).slice(-8000); });
  const relogio = setTimeout(() => { motivo = 'A sincronização passou de 20 minutos e foi encerrada.'; filho.kill(); }, TEMPO_MAXIMO_MS);

  const escrever = (msg) => new Promise((resolve) => {
    if (filho.stdin.destroyed || filho.stdin.write(`${JSON.stringify(msg)}\n`)) return setImmediate(resolve);
    const seguir = () => { filho.stdin.off('drain', seguir); filho.stdin.off('close', seguir); resolve(); };
    filho.stdin.on('drain', seguir);
    filho.stdin.on('close', seguir);
    return undefined;
  });

  try {
    for await (const linha of readline.createInterface({ input: filho.stdout, crlfDelay: Infinity })) {
      const m = JSON.parse(linha);
      if (m.op === 'ler') {
        await responderLeitura(app, escrever, m);
      } else if (m.op === 'agora') {
        const r = await app.services.Protheus.connectAndQuery('SELECT CONVERT(varchar(19), GETDATE(), 120) AGORA');
        await escrever({ agora: r[0] && r[0].AGORA });
      } else if (m.op === 'arquivo' && m.nome === 'status.json') {
        // O "terminou bem" dele só vale depois que os dois arquivos estão gravados aqui.
        ctx.final = m.conteudo;
        if (m.conteudo.rodando) ctx.status = { ...ctx.status, ...m.conteudo };
      } else if (m.op === 'arquivo') {
        recebidos[m.nome] = m.conteudo;
      }
    }
  } catch (err) {
    motivo = motivo || err.message;
    filho.kill();
  }
  const codigo = await fim;
  clearTimeout(relogio);

  const final = ctx.final || {};
  if (codigo === 0 && final.ok && recebidos['cadastros.json'] && recebidos['snapshot.json']) {
    gravarJson('cadastros.json', recebidos['cadastros.json']);
    gravarJson('snapshot.json', recebidos['snapshot.json']);
    return { ...final, rodando: false, ok: true, erro: '' };
  }
  if (log) console.error('[validador-fiscal] fim do log da carga:\n' + log.slice(-2000));
  return { ...final, rodando: false, ok: false, erro: motivo || final.erro || 'A sincronização terminou sem resultado. Avise a TI.' };
}

// Inicia a carga e volta na hora. `fim` resolve com o status final (nunca rejeita).
function iniciarCarga(app, { origem = 'botao' } = {}) {
  if (atual) return { iniciou: false, fim: atual.fim };
  const ctx = { status: { rodando: true, ok: null, erro: '', etapa: 'Conectando', passo: 0, passos: 0, linhas: 0, origem, inicio: new Date().toISOString() } };
  atual = ctx;
  ctx.fim = (async () => {
    let s;
    try {
      gravarJson('status.json', ctx.status);   // se a API cair no meio, a próxima leitura acusa
      s = await executar(app, ctx);
    } catch (err) {
      console.error('[validador-fiscal] carga falhou:', err);
      s = { rodando: false, ok: false, erro: 'Falha inesperada na sincronização. Avise a TI.' };
    }
    s = { ...s, origem, fim: new Date().toISOString() };
    try { gravarJson('status.json', s); } catch (err) { console.error('[validador-fiscal] status não gravado:', err.message); }
    atual = null;
    return s;
  })();
  return { iniciou: true, fim: ctx.fim };
}

// ---------------------------------------------------------------------------
// Consultas da tela (mesmas regras do servidor.py do Diego)
// ---------------------------------------------------------------------------
const semAcento = (s) => String(s || '').normalize('NFKD').replace(/[^\x00-\x7F]/g, '').toUpperCase();

function medir(v, filial) {
  const linhas = v.linhas.filter((l) => !filial || !l.f || l.f === filial);
  const q = linhas.reduce((s, l) => s + l.q, 0);
  const n = linhas.reduce((s, l) => s + l.n, 0);
  return { linhas, q, n, sit: v.fixo || q ? v.sev : 'ok' };
}

// Texto de busca por registro e totais por aba, preparados uma vez por carga.
const lerCadastros = () => lerJson('cadastros.json', (d) => {
  d.resumo = {};
  for (const [nome, a] of Object.entries(d.abas)) {
    const colunasTexto = a.fmt.map((f, i) => (f === 't' ? i : -1)).filter((i) => i >= 0);
    for (const r of a.registros) {
      const b = semAcento(colunasTexto.map((i) => r.c[i]).filter(Boolean).join(' '));
      r.b = `${b} ${b.replace(/[./-]/g, '')}`;
    }
    d.resumo[nome] = { todos: a.registros.length, incompletos: a.registros.filter((r) => r.k.length).length };
  }
  return d;
});

const limparFilial = (v) => String(v || '').replace(/[^0-9A-Za-z]/g, '').slice(0, 4);

function lerFiltro(q = {}) {
  const sit = String(q.sit || 'todos');
  return {
    aba: String(q.aba || 'prod'),
    sit: /^(todos|incompletos|campo:[a-z]{1,10})$/.test(sit) ? sit : 'todos',
    uso: q.uso === '1',
    busca: semAcento(q.q).slice(0, 60).trim(),
    filial: limparFilial(q.filial)
  };
}

function filtrarCadastro(a, { sit, uso, busca, filial }) {
  let regs = filial ? a.registros.filter((r) => !r.f || r.f === filial) : a.registros;
  const contagem = { todos: regs.length, incompletos: regs.filter((r) => r.k.length).length, uso: regs.filter((r) => r.u).length };
  if (sit === 'incompletos') regs = regs.filter((r) => r.k.length);
  else if (sit.startsWith('campo:')) regs = regs.filter((r) => r.k.includes(sit.slice(6)));
  if (uso) regs = regs.filter((r) => r.u);
  if (busca) {
    const termos = busca.split(/\s+/);
    regs = regs.filter((r) => termos.every((t) => r.b.includes(t)));
  }
  return { regs, contagem };
}

// Nome do campo no meio da frase: "Origem" vira "origem"; siglas (NCM, GTIN) e nome próprio ficam.
const minuscula = (s) => (/^([A-Z]{2}|Suframa)/.test(s) ? s : s.charAt(0).toLowerCase() + s.slice(1));

function descreverFiltro(a, { sit, uso, busca, filial }) {
  const partes = [];
  if (sit === 'incompletos') partes.push(a.rotulos.incompletos.toLowerCase());
  else if (sit.startsWith('campo:')) {
    const c = a.campos.find((x) => x.k === sit.slice(6)) || { nome: sit.slice(6), pct: 0 };
    const nome = minuscula(c.nome);
    if (c.pct == null) partes.push(`com ${nome}`);
    else if ((c.medida || 'preenchido') === 'preenchido') partes.push(`sem ${nome}`);
    else partes.push(`com ${nome} a corrigir`);   // o cartão conta também valor errado, não só vazio
  }
  if (uso) partes.push(a.rotulos.uso_curto);
  if (busca) partes.push(`busca "${busca.toLowerCase()}"`);
  if (filial) partes.push(`filial ${filial}`);
  return partes.join(', ') || 'todos';
}

// Aba + registros filtrados. null = sem carga ou aba inexistente.
function consultarCadastro(query) {
  const d = lerCadastros();
  const f = lerFiltro(query);
  if (!d || !Object.hasOwn(d.abas, f.aba)) return null;
  const a = d.abas[f.aba];
  return { d, a, f, ...filtrarCadastro(a, f), texto: descreverFiltro(a, f) };
}

function paginaCadastro(query = {}) {
  const r = consultarCadastro(query);
  if (!r) return null;
  const inteiro = (v, padrao) => (/^\d+$/.test(String(v)) ? Number(v) : padrao);
  const inicio = inteiro(query.inicio, 0);
  const qtd = Math.min(100, Math.max(1, inteiro(query.qtd, 25)));
  const { titulo, unidade, colunas, fmt, campos, rotulos, rotina, escopo, apoio } = r.a;
  return {
    titulo, unidade, colunas, fmt, campos, rotulos, rotina, escopo, apoio,
    gerado: r.d.gerado, aba: r.f.aba, contagem: r.contagem, total: r.regs.length, inicio, resumo: r.d.resumo,
    linhas: r.regs.slice(inicio, inicio + qtd).map(({ c, k, u, f }) => ({ c, k, u, f }))
  };
}

module.exports = {
  montarSql, iniciarCarga, status, lerRetrato, caminhoRetrato, lerCadastros,
  medir, limparFilial, consultarCadastro, filtrarCadastro, paginaCadastro
};
