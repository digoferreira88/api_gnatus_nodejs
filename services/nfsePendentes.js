// services/nfsePendentes.js — NFS-e emitidas pelo Asaas que ainda não entraram no Protheus.
//
// A rotina do Protheus (U_ZEPJOB) grava as pendências numa tabela, que lemos por SQL; o botão
// "Enviar para o Protheus" pede a ela para tentar de novo UMA nota. Nada aqui emite NFS-e.
// Desenho: docs/superpowers/specs/2026-12-29-nfse-pendentes-protheus-design.md
//
// Config (.env): NFSE_PENDENTES (1 liga; padrão desligada), PROTHEUS_ESPELHO_URL (padrão: a mesma
// base do writeback da NFS-e) e PROTHEUS_API_USER/PASS.

const Auditoria = require('./auditoria');

const ROTA = '/gnatus/espelhonfse/v1/enviar';
const ATRASO_MS = 15 * 60e3;           // a rotina passa a cada 5 min
const RE_ID = /^\d{1,5}\/\d{1,15}$/;   // série/número da DPS
const QUEM = { CLIENTE: 'Cadastro', PRODUTO: 'Cadastro', DIFERENTE_DA_NOTA: 'Fiscal', NUMERO_OCUPADO: 'Faturamento',
  EM_ANDAMENTO: '', SEM_XML: '', SITUACAO: '' };   // '' = passa sozinho, ninguém precisa agir
const PRAZO_ENVIO_MS = 10 * 60e3;      // quanto a rotina leva para dizer o que houve com um envio sem resposta

// SELECTs da ZEP010 (contrato do Diego, 30/12/2026). Horas em Brasília, 'AAAAMMDD HH:MM:SS'.
//   lista:     as pendências; envio_sem_resultado = hora do último clique ainda sem resultado
//   conferida: última execução da rotina, com ou sem pendência
//   saiu:      o que houve com uma nota que não está mais na lista
// Sem NOLOCK (leria gravação pela metade), mas cedendo a vez ao Protheus e sem esperar trava.
const PRE = 'SET DEADLOCK_PRIORITY LOW; SET LOCK_TIMEOUT 5000; ';
const ZEP = "FROM dbo.ZEP010 WHERE ZEP_FILIAL='01'";
const hora = (c) => `STUFF(STUFF(STUFF(${c},13,0,':'),11,0,':'),9,0,' ')`;
const FONTE = {
  lista: `${PRE}SELECT RTRIM(ZEP_ID) id, RTRIM(ZEP_TIPO) tipo, CASE WHEN ZEP_ENVIA='S' THEN 'S' ELSE 'N' END aceita_envio,
            RTRIM(ZEP_NFSE) nfse, RTRIM(ZEP_CLIENT) cliente, RTRIM(ZEP_DOCTO) documento, RTRIM(ZEP_EMISSA) emissao,
            CAST(ZEP_VALOR AS decimal(14,2)) valor, RTRIM(ZEP_CODIGO) codigo, RTRIM(ZEP_MOTIVO) motivo, RTRIM(ZEP_RESOLV) resolver,
            REPLACE(RTRIM(ZEP_DIFERE),'; ',CHAR(10)) diferencas, ${hora('ZEP_DESDE')} desde,
            CASE WHEN ZEP_ENVEM>ZEP_CONFER THEN ${hora('ZEP_ENVEM')} ELSE '' END envio_sem_resultado
       ${ZEP} AND ZEP_STATUS='P' AND D_E_L_E_T_=' ' ORDER BY ZEP_DESDE, LEN(ZEP_ID), ZEP_ID`,
  conferida: `${PRE}SELECT ${hora('ZEP_CONFER')} conferida ${ZEP} AND ZEP_ID='EXECUCAO' AND D_E_L_E_T_=' '`,
  saiu: `${PRE}SELECT RTRIM(ZEP_NOTA) nota, RTRIM(ZEP_CODIGO) codigo ${ZEP} AND ZEP_ID=@id AND D_E_L_E_T_=' '`
};

class ErroPendentes extends Error { constructor(status, message) { super(message); this.status = status; } }

const trim = (v) => String(v == null ? '' : v).trim();
const ligada = () => /^(1|true|on|sim)$/i.test(trim(process.env.NFSE_PENDENTES)) && !!FONTE.lista && !!FONTE.conferida;
const semPonto = (s) => trim(s).replace(/\.+$/, '');
const frase = (s) => { const t = semPonto(s); return t ? t[0].toUpperCase() + t.slice(1) + '.' : ''; };

function dia(v) {
  const m = trim(v).match(/^(\d{4})-?(\d{2})-?(\d{2})/);
  return m ? `${m[1]}-${m[2]}-${m[3]}` : '';
}

// 'AAAAMMDD HH:MM[:SS]' em Brasília -> instante; null se não der para ler.
function instante(v) {
  const h = trim(v).match(/[ T](\d{2}:\d{2})(:\d{2})?/), d = dia(v);
  if (!d || !h) return null;
  const t = new Date(`${d}T${h[1]}${h[2] || ':00'}-03:00`);
  return isNaN(t.getTime()) ? null : t;
}

function textos(v) {
  if (Array.isArray(v)) return v.map(trim).filter(Boolean);
  const s = trim(v);
  if (s.startsWith('[')) { try { return textos(JSON.parse(s)); } catch { /* não era JSON: uma por linha */ } }
  return s.split(/\r?\n/).map(trim).filter(Boolean);
}

// Clique sem resposta: até a rotina passar, a linha guarda o motivo ANTIGO, que a pessoa pode ter acabado de corrigir.
function semResultado(v, agora) {
  const em = instante(v);
  if (!em) return null;
  const d = dia(v), h = trim(v).slice(9, 14), hoje = agora.toLocaleDateString('sv-SE', { timeZone: 'America/Sao_Paulo' });
  const demorou = agora - em > PRAZO_ENVIO_MS;
  return {
    motivo: `O envio ${d === hoje ? `das ${h}` : `de ${d.slice(8)}/${d.slice(5, 7)} às ${h}`} ainda não tem resultado.`,
    resolver: `A rotina confere em até 10 minutos.${demorou ? ' Avise a TI.' : ''}`, quem: demorou ? 'TI' : '', diferencas: []
  };
}

// `id`: nota que a tela acompanha; se não está mais na lista, `saiu` diz se entrou ou se foi cancelada.
async function listar(app, { agora = new Date(), id } = {}) {
  const { Protheus } = app.services;
  const [linhas, c] = await Promise.all([Protheus.connectAndQuery(FONTE.lista, {}), Protheus.connectAndQuery(FONTE.conferida, {})]);
  const conferida = instante(c[0] && c[0].conferida);
  const daRotina = (l) => trim(l.tipo).toUpperCase() === 'ROTINA';
  const docs = linhas.filter((l) => !daRotina(l)).sort((a, b) => trim(a.desde).localeCompare(trim(b.desde))).map((l) => {
    const cancelada = trim(l.tipo).toUpperCase() === 'CANCELAMENTO', quem = QUEM[trim(l.codigo).toUpperCase()];
    return {
      id: trim(l.id), cancelada, aceitaEnvio: !cancelada && trim(l.aceita_envio).toUpperCase() === 'S',
      nfse: trim(l.nfse), emissao: dia(l.emissao), cliente: trim(l.cliente), documento: trim(l.documento), valor: Number(l.valor) || null,
      motivo: frase(l.motivo), resolver: frase(l.resolver), quem: cancelada || quem === undefined ? 'TI' : quem,
      diferencas: textos(l.diferencas), desde: dia(l.desde), ...semResultado(l.envio_sem_resultado, agora)
    };
  });
  let saiu = null;
  if (typeof id === 'string' && RE_ID.test(id) && !docs.some((d) => d.id === id)) {
    const [s] = await Protheus.connectAndQuery(FONTE.saiu, { id });
    const nota = trim(s && s.nota), cancelada = trim(s && s.codigo).toUpperCase() === 'CANCELADA';
    if (nota || cancelada) saiu = { nota, cancelada: !nota };
  }
  return {
    docs, saiu, avisos: linhas.filter(daRotina).map((l) => `${frase(l.motivo)} ${frase(l.resolver)}`.trim()),
    conferidaEm: conferida ? conferida.toISOString() : null, atrasada: !conferida || agora - conferida > ATRASO_MS
  };
}

// ---------------------------------------------------------------------------
// Envio: um por vez em toda a intranet, porque o REST do Protheus tem poucas vagas.
// ---------------------------------------------------------------------------
let ocupado = null;
const livre = async () => { while (ocupado) await ocupado; };

// relerEm: em quantos segundos a tela relê a lista; null = não precisa.
function interpretar({ status, corpo, naoChegou, id, nfse }) {
  const n = `NFS-e ${nfse}`, c = corpo || {}, r = trim(c.resultado).toUpperCase(), nota = trim(c.nota);
  const sai = (resultado, tipo, message) => ({ resultado, tipo, message, relerEm: 0 });
  const falha = { resultado: 'FALHA', tipo: 'danger', message: `O envio da ${n} falhou. Se repetir, avise a TI.`, relerEm: 0 };
  const incerto = { resultado: 'INCERTO', tipo: 'warning', message: `Não deu para confirmar o envio da ${n}. Aguarde: a lista vai ser atualizada.`, relerEm: 60 };
  if (naoChegou) return falha;
  const cod = trim(c.codigo).toUpperCase();
  if (status === 403 && cod === 'LOGIN_INVALIDO') return sai(cod, 'danger', 'Seu login do Protheus não foi encontrado ou está bloqueado. Fale com a TI.');
  if (status === 403) return sai('SEM_ACESSO', 'danger', `O Protheus não autorizou a intranet a enviar a ${n}. Avise a TI.`);
  if (status === 503 && ['SEM_ROTINA', 'SEM_LISTA'].includes(cod)) return sai('INDISPONIVEL', 'danger', `O Protheus não está disponível para envio agora. A ${n} não foi enviada.`);
  if (status === 404) return r === 'NAO_PENDENTE' ? sai(r, 'warning', `A ${n} não está mais pendente.`) : falha;
  if ([400, 401].includes(status)) return falha;   // 500 não: a gravação pode terminar depois
  if ((status === 200 || status === 202) && (!trim(c.id) || trim(c.id) === id)) {
    if (r === 'GRAVADA') return sai(r, 'success', `${n} gravada no Protheus${nota ? ` como nota ${nota}` : ''}.`);
    if (r === 'JA_EXISTIA') return sai(r, 'success', `A ${n} já estava no Protheus${nota ? `, na nota ${nota}` : ''}.`);
    if (r === 'CANCELADA') return sai(r, 'success', `A ${n} foi cancelada e não precisa entrar no Protheus.`);
    if (r === 'PENDENTE') return sai(r, 'warning', `A ${n} ainda não entrou: ${semPonto(c.motivo) || 'o Protheus não informou o motivo'}. ${frase(c.resolver)}`.trim()
      + (textos(c.diferencas).length ? ` Diferenças: ${textos(c.diferencas).join('; ')}.` : ''));
    if (r === 'RECEBIDA') return { resultado: r, tipo: 'success', message: `O Protheus recebeu o pedido da ${n}. O resultado aparece aqui em alguns minutos.`, relerEm: 30 };
  }
  return incerto;   // respondeu, mas não dá para saber se gravou
}

// Uma chamada só: repetir ocuparia outra vaga sem saber se a primeira ainda roda.
async function chamar(id, login, tempoMs) {
  const base = (trim(process.env.PROTHEUS_ESPELHO_URL) || trim(process.env.PROTHEUS_NFSE_URL) || trim(process.env.PROTHEUS_API_URL)).replace(/\/$/, '');
  const cred = Buffer.from(`${trim(process.env.PROTHEUS_API_USER)}:${trim(process.env.PROTHEUS_API_PASS)}`).toString('base64');
  try {
    const r = await fetch(base + ROTA, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Basic ${cred}` },
      body: JSON.stringify({ id, login }), signal: AbortSignal.timeout(tempoMs)
    });
    const txt = await r.text();
    let corpo = null; try { corpo = JSON.parse(txt); } catch { /* sem o corpo combinado */ }
    return { status: r.status, corpo };
  } catch (e) {
    const code = String((e.cause && e.cause.code) || e.code || '');
    console.warn('[nfsePendentes] envio sem resposta:', code || e.name);
    return { status: 0, naoChegou: /^(ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|UND_ERR_CONNECT_TIMEOUT)$/.test(code) || /Invalid URL|Failed to parse URL/i.test(e.message) };
  }
}

const SEM_CODIGO = 'O seu cadastro na intranet está sem o código do Protheus. Peça à TI para preencher.';

async function preparar(app, id, user) {
  if (!user.codigoProtheus) throw new ErroPendentes(400, SEM_CODIGO);
  let doc, login;
  try {
    const [lista, u] = await Promise.all([listar(app), app.services.Protheus.connectAndQuery(
      'SELECT TOP 1 RTRIM(USR_CODIGO) login FROM SYS_USR WHERE USR_ID = @cod', { cod: user.codigoProtheus })]);
    doc = lista.docs.find((d) => d.id === id); login = trim(u[0] && u[0].login);
  } catch (e) {
    console.error('[nfsePendentes] leitura antes do envio:', e.message);
    throw new ErroPendentes(503, 'Não foi possível ler as pendências. Nada foi enviado. Tente de novo; se continuar, avise a TI.');
  }
  if (!login) throw new ErroPendentes(400, SEM_CODIGO);
  if (doc && !doc.aceitaEnvio) throw new ErroPendentes(409, `A NFS-e ${doc.nfse} não aceita envio: quem resolve é ${doc.quem === 'TI' ? 'a TI' : `o setor ${doc.quem}`}.`);
  return { doc, login };
}

// A linha guarda outro código: a resposta foi só daquele clique (outra nota sendo enviada, portal
// nacional fora do ar) e o Protheus nem chegou a olhar o que a pessoa corrigiu.
async function soDesteClique(app, id, codigo) {
  try {
    const l = (await app.services.Protheus.connectAndQuery(FONTE.lista, {})).find((x) => trim(x.id) === id);
    return !!l && !!trim(codigo) && trim(l.codigo).toUpperCase() !== trim(codigo).toUpperCase();
  } catch { return false; }
}

async function enviar(app, { id, user, req, tempoMs = 60000, descansoMs = 60000 }) {
  if (!ligada()) throw new ErroPendentes(404, 'O envio para o Protheus ainda não está ligado na intranet.');
  if (typeof id !== 'string' || !RE_ID.test(id)) throw new ErroPendentes(400, 'Nota inválida. Atualize a lista e tente de novo.');
  if (ocupado) throw new ErroPendentes(409, 'Outro envio está em andamento. Aguarde um minuto e tente de novo.');
  let soltar; ocupado = new Promise((ok) => { soltar = () => { ocupado = null; ok(); }; });
  let segurar = false;
  try {
    const { doc, login } = await preparar(app, id, user);
    if (!doc) return { resultado: 'NAO_PENDENTE', tipo: 'warning', message: 'Esta nota não está mais pendente.', relerEm: 0 };
    const resposta = await chamar(id, login, tempoMs);
    const r = interpretar({ ...resposta, id, nfse: doc.nfse });
    if (r.resultado === 'PENDENTE' && await soDesteClique(app, id, resposta.corpo.codigo)) r.message += ' A correção ainda não foi conferida.';
    segurar = r.resultado === 'INCERTO';   // o Protheus pode ainda estar gravando
    await Auditoria.registrar(app, {
      modulo: 'Fiscal', submodulo: 'NFSe', acao: 'ENVIAR_ESPELHO_PROTHEUS',
      severidade: r.resultado === 'GRAVADA' ? 'CRITICO' : ['FALHA', 'INCERTO', 'SEM_ACESSO'].includes(r.resultado) ? 'ALERTA' : 'INFO',
      req, idUsuario: user.id, usuarioNome: user.nome, entidade: 'nfse', entidadeId: doc.nfse, descricao: r.message,
      meta: { id, login, http: resposta.status, resultado: r.resultado, codigo: trim(resposta.corpo && resposta.corpo.codigo), nota: trim(resposta.corpo && resposta.corpo.nota) }
    });
    return r;
  } finally {
    if (segurar) setTimeout(soltar, descansoMs).unref(); else soltar();
  }
}

module.exports = { FONTE, ErroPendentes, ligada, listar, enviar, interpretar, livre };
