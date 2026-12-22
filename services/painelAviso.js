// services/painelAviso.js — regras dos avisos semanais aos gestores (Gestão à
// Vista). Funções puras: o banco e o envio ficam em services/painelAvisoGravar.js.
//
// Datas de calendário são texto 'YYYY-MM-DD' no fuso de Brasília (sem horário de
// verão desde 2019, então -03:00 fixo, como em painelRegua.inicioDaRegua).
//
// Ciclo = o dia do envio da semana: a segunda (ou o dia configurado), empurrado
// para o próximo dia útil se for feriado. O primeiro ciclo de cada mês é o
// fechamento do mês anterior; o lembrete sai 2 dias depois, em dia útil.

const trim = (v) => String(v == null ? '' : v).trim();
// Coluna DATE do Postgres chega como Date na meia-noite LOCAL do processo (a VPS roda
// em UTC, os testes em Brasília): o dia certo são os componentes locais, não o ISO.
const dois = (n) => String(n).padStart(2, '0');
const diaDe = (v) => (v instanceof Date ? `${v.getFullYear()}-${dois(v.getMonth() + 1)}-${dois(v.getDate())}` : trim(v).slice(0, 10));

// ---------- calendário ----------
const DIA_MS = 864e5;
const BRT_MS = 3 * 3600e3;
const MESES = ['janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho', 'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro'];

const meioDia = (dia) => new Date(`${dia}T12:00:00Z`);
const somarDias = (dia, n) => new Date(meioDia(dia).getTime() + n * DIA_MS).toISOString().slice(0, 10);
const diaDaSemana = (dia) => meioDia(dia).getUTCDay();   // 0 = domingo
const meiaNoite = (dia) => new Date(`${dia}T00:00:00-03:00`);
const diaEm = (data) => new Date(new Date(data).getTime() - BRT_MS).toISOString().slice(0, 10);   // dia de Brasília
const primeiroDoMes = (dia) => `${dia.slice(0, 7)}-01`;
const mesSeguinte = (dia1) => somarDias(`${dia1.slice(0, 7)}-28`, 4).slice(0, 7) + '-01';
const mesAnterior = (dia1) => somarDias(dia1, -1).slice(0, 7) + '-01';
const ddmm = (dia) => `${dia.slice(8, 10)}/${dia.slice(5, 7)}`;
const nomeDoMes = (dia1) => `${MESES[Number(dia1.slice(5, 7)) - 1]} de ${dia1.slice(0, 4)}`;

function diaUtil(dia, feriados = []) {
  const d = diaDaSemana(dia);
  return d >= 1 && d <= 5 && !feriados.includes(dia);
}

function proximoDiaUtil(dia, feriados = []) {
  let d = dia;
  for (let i = 0; i < 15 && !diaUtil(d, feriados); i++) d = somarDias(d, 1);
  return d;
}

const segundaDa = (dia) => somarDias(dia, -((diaDaSemana(dia) + 6) % 7));

function cicloDaSemana(hoje, { avisoDia = 1, feriados = [] } = {}) {
  return proximoDiaUtil(somarDias(segundaDa(hoje), Math.min(Math.max(Number(avisoDia) || 1, 1), 5) - 1), feriados);
}

function ehFechamento(ciclo, cfg = {}) {
  const anterior = cicloDaSemana(somarDias(segundaDa(ciclo), -7), cfg);
  if (anterior.slice(0, 7) === ciclo.slice(0, 7)) return { fechamento: false, mesRef: null };
  return { fechamento: true, mesRef: mesAnterior(primeiroDoMes(ciclo)) };
}

const diaDoLembrete = (ciclo, feriados = []) => proximoDiaUtil(somarDias(ciclo, 2), feriados);

// ---------- períodos ----------
// Fim do período para o rótulo: meia-noite exata pertence ao dia anterior
const diaDoFim = (ate) => diaEm(new Date(ate).getTime() - 1);

function periodos({ agora, fechamento, mesRef }) {
  if (fechamento) {
    const atual = { de: meiaNoite(mesRef), ate: meiaNoite(mesSeguinte(mesRef)), rotulo: nomeDoMes(mesRef) };
    const ant = mesAnterior(mesRef);
    return { atual, anterior: { de: meiaNoite(ant), ate: meiaNoite(mesRef), rotulo: nomeDoMes(ant) } };
  }
  const hoje = diaEm(agora);
  const ini = primeiroDoMes(hoje);
  const de = meiaNoite(ini);
  const ate = new Date(agora);
  const deAnt = meiaNoite(mesAnterior(ini));
  const ateAnt = new Date(Math.min(deAnt.getTime() + (ate.getTime() - de.getTime()), de.getTime()));
  return {
    atual: { de, ate, rotulo: `${ddmm(ini)} a ${ddmm(diaDoFim(ate))}` },
    anterior: { de: deAnt, ate: ateAnt, rotulo: `${ddmm(mesAnterior(ini))} a ${ddmm(diaDoFim(ateAnt))}` }
  };
}

// ---------- números de um setor (ou de todos os setores do gestor) ----------
// `ciclos` = linhas de tab_painel_card_ciclo desde o início da contagem. Card conta
// em cada setor distinto dos responsáveis (regra do painel); no total do gestor,
// uma vez só. Pessoa "da equipe" = responsável cujo setor é um dos `setores`.
const ms = (v) => new Date(v).getTime();
const dentro = (v, p) => v != null && ms(v) >= p.de.getTime() && ms(v) < p.ate.getTime();
const pct = (a, b) => (b ? Math.round(a / b * 100) : null);
const aberto = (c) => c.situacao === 'ABERTO' && !c.sumiu_em;
const setoresDoCard = (c, setorPorUsuario) =>
  [...new Set((c.responsaveis || []).map(n => setorPorUsuario.get(n)).filter(Boolean))];

function fluxos(cs, p) {
  const concl = cs.filter(c => c.situacao === 'CONCLUIDO' && dentro(c.concluido_em, p));
  return {
    entraram: cs.filter(c => dentro(c.criado_em, p)).length,
    concluidos: concl.length,
    concluidosNoPrazo: concl.filter(c => c.concluido_no_prazo === true).length
  };
}

function maisAtrasaEm({ cs, eventos, p, daEquipe }) {
  const atrasou = new Map(), teve = new Map();
  const add = (m, n, id) => { if (!m.has(n)) m.set(n, new Set()); m.get(n).add(id); };
  for (const e of eventos) {
    if (!dentro(e.em, p)) continue;
    for (const n of e.responsaveis || []) {
      if (!daEquipe(n)) continue;
      add(teve, n, e.card_id);
      if (e.tipo === 'ATRASOU' || e.tipo === 'EXPIROU') add(atrasou, n, e.card_id);
    }
  }
  for (const c of cs) {
    const abertoNoPeriodo = ms(c.criado_em) < p.ate.getTime() && (!c.encerrado_em || ms(c.encerrado_em) >= p.de.getTime());
    if (abertoNoPeriodo) (c.responsaveis || []).filter(daEquipe).forEach(n => add(teve, n, c.card_id));
  }
  let melhor = null;
  for (const [nome, ids] of atrasou) {
    const de = new Set([...(teve.get(nome) || []), ...ids]).size;
    const l = { nome, qtd: ids.size, de, pct: pct(ids.size, de) };
    if (!melhor || l.qtd > melhor.qtd || (l.qtd === melhor.qtd && (l.pct > melhor.pct || (l.pct === melhor.pct && l.nome < melhor.nome)))) melhor = l;
  }
  return melhor;
}

function numerosDoSetor({ setores, ciclos, eventos = [], setorPorUsuario, periodos: per, fotoAnterior = new Map(), inicio }) {
  const alvo = new Set(setores);
  const daEquipe = (n) => alvo.has(setorPorUsuario.get(n));
  const cs = ciclos.filter(c => c.situacao !== 'FORA' && setoresDoCard(c, setorPorUsuario).some(s => alvo.has(s)));
  const abertos = cs.filter(aberto);
  const expirados = abertos.filter(c => c.expirado).length;
  const atrasados = abertos.filter(c => !c.expirado && c.atrasado).length;
  const noPrazo = abertos.length - expirados - atrasados;

  const foto = setores.map(s => fotoAnterior.get(s)).filter(Boolean);
  const fotoAbertos = foto.reduce((t, f) => t + Number(f.abertos || 0), 0);
  const fotoNoPrazo = foto.reduce((t, f) => t + Number(f.no_prazo || 0), 0);

  const ids = new Set(cs.map(c => c.card_id));
  const doSetor = eventos.filter(e => ids.has(e.card_id));
  const conc = new Map();
  abertos.forEach(c => (c.responsaveis || []).filter(daEquipe).forEach(n => conc.set(n, (conc.get(n) || 0) + 1)));
  const [topo] = [...conc.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));

  return {
    abertos: abertos.length, noPrazo, atrasados, expirados,
    pctNoPrazo: pct(noPrazo, abertos.length),
    pctAnterior: pct(fotoNoPrazo, fotoAbertos),
    ...fluxos(cs, per.atual),
    anterior: per.anterior.de.getTime() >= new Date(inicio).getTime() ? fluxos(cs, per.anterior) : null,
    maisAtrasa: maisAtrasaEm({ cs, eventos: doSetor, p: per.atual, daEquipe }),
    maisConcentra: topo ? { nome: topo[0], qtd: topo[1], pct: pct(topo[1], abertos.length) } : null
  };
}

// ---------- os cards que pedem ação ----------
const diasEntre = (de, ate) => (de == null ? 0 : Math.max(0, Math.round((meioDia(diaEm(ate)) - meioDia(diaEm(de))) / DIA_MS)));
const porId = (a, b) => String(a).localeCompare(String(b), undefined, { numeric: true });

function escolherCards({ setores, ciclos, setorPorUsuario, naFaseDesde = new Map(), promessas = [], repasses = [], pipesComErro = new Set(), agora, limite = 5 }) {
  const alvo = new Set(setores);
  // promessa vale para o setor de quem prometeu (spec: "dele ou de outro gestor do mesmo setor")
  const doSetor = (p) => !trim(p.setor) || alvo.has(trim(p.setor));
  const comPromessa = new Set(promessas.filter(p => p.status === 'ABERTA' && doSetor(p)).map(p => trim(p.card_id)));
  const repassados = new Set(repasses.filter(r => r.status === 'REPASSADA').map(r => trim(r.card_id)));
  const vencida = new Map();
  promessas.filter(p => p.status === 'VENCEU' && p.acao !== 'REPASSAR' && doSetor(p))
    .forEach(p => { const k = trim(p.card_id); if (!vencida.has(k) || diaDe(p.prazo) > diaDe(vencida.get(k).prazo)) vencida.set(k, p); });

  const elegiveis = new Map();
  for (const c of ciclos) {
    if (!aberto(c) || pipesComErro.has(trim(c.pipe_id))) continue;
    const s = setoresDoCard(c, setorPorUsuario).filter(x => alvo.has(x)).sort();
    elegiveis.set(trim(c.card_id), { c, setor: s[0] || null });
  }
  const situacao = (c) => (c.expirado ? 'EXPIRADO' : c.atrasado ? 'ATRASADO' : 'NO_PRAZO');
  const dias = (c) => (c.expirado ? diasEntre(c.vencimento || c.expirou_em, agora)
    : c.atrasado ? diasEntre(naFaseDesde.get(trim(c.card_id)) || c.atrasou_em, agora) : 0);
  const item = (c, setor, extra = {}) => ({
    cardId: trim(c.card_id), pipeId: trim(c.pipe_id), titulo: trim(c.titulo), setor, situacao: situacao(c), dias: dias(c),
    faseId: c.fase_id || null, responsaveis: c.responsaveis || [], repasseDe: null, repassadoPor: null, prometidoPara: null, ...extra
  });

  const lista = [];
  const usados = new Set();
  const por = (x) => { if (lista.length < limite && !usados.has(x.cardId)) { lista.push(x); usados.add(x.cardId); } };

  // 1. repassados para um dos setores, do mais antigo
  repasses.filter(r => r.status === 'REPASSADA' && alvo.has(trim(r.setor_destino)))
    .sort((a, b) => porId(a.id, b.id))
    .forEach(r => {
      const c = elegiveis.get(trim(r.card_id))?.c;
      if (c && !comPromessa.has(trim(c.card_id))) por(item(c, trim(r.setor_destino), { repasseDe: Number(r.id), repassadoPor: trim(r.gestor_nome) }));
    });

  const criticos = [...elegiveis.values()].filter(({ c, setor }) => setor && (c.expirado || c.atrasado)
    && !comPromessa.has(trim(c.card_id)) && !repassados.has(trim(c.card_id)));
  // 2. promessa vencida sem andar volta marcada
  criticos.filter(({ c }) => vencida.has(trim(c.card_id)))
    .sort((a, b) => porId(a.c.card_id, b.c.card_id))
    .forEach(({ c, setor }) => por(item(c, setor, { prometidoPara: diaDe(vencida.get(trim(c.card_id)).prazo) })));
  // 3. expirados (há mais dias) e 4. atrasados (há mais dias na fase)
  criticos.map(({ c, setor }) => item(c, setor))
    .sort((a, b) => (a.situacao === b.situacao ? 0 : a.situacao === 'EXPIRADO' ? -1 : 1) || b.dias - a.dias || porId(a.cardId, b.cardId))
    .forEach(por);
  return lista;
}

// ---------- promessas ----------
const ACOES_COM_PRAZO = ['COBRAR', 'REDISTRIBUIR', 'ENCERRAR'];
const FINAIS = ['ANDOU', 'ANDOU_ATRASO', 'CANCELADA', 'REPASSADA', 'ATENDIDA'];

// lidoEm = leitura do Pipefy que alimentou o aviso. Card que andou entre ela e a
// ciência (a página ainda o mostrava pendente) não conta a favor nem contra.
function avaliarPromessa({ promessa: p, eventos, ciclo, agora, lidoEm = null }) {
  if (FINAIS.includes(p.status) || p.acao === 'REPASSAR') return { status: p.status, em: null, motivo: null };
  const desde = ms(p.criado_em);
  const conta = (e) => e.tipo === 'MUDOU_FASE' || e.tipo === 'CONCLUIU'
    || (p.acao === 'REDISTRIBUIR' && e.tipo === 'MUDOU_RESP')
    || (p.acao === 'ENCERRAR' && e.tipo === 'SAIU' && e.para === 'EXCLUIDO');
  const doCard = eventos.filter(e => trim(e.card_id) === trim(p.card_id) && conta(e));
  const [primeiro] = doCard.filter(e => ms(e.em) > desde).sort((a, b) => ms(a.em) - ms(b.em));
  const fimPrazo = meiaNoite(somarDias(diaDe(p.prazo), 1));
  if (primeiro) {
    return { status: ms(primeiro.em) < fimPrazo.getTime() ? 'ANDOU' : 'ANDOU_ATRASO', em: new Date(primeiro.em).toISOString(), motivo: primeiro.tipo };
  }
  if (lidoEm && doCard.some(e => ms(e.em) > ms(lidoEm) && ms(e.em) <= desde)) {
    return { status: 'CANCELADA', em: new Date(agora).toISOString(), motivo: 'RESOLVIDO_ANTES_DA_CIENCIA' };
  }
  if (ciclo && ['EXCLUIDO', 'SAIU', 'FORA'].includes(ciclo.situacao)) {
    return { status: 'CANCELADA', em: new Date(agora).toISOString(), motivo: `CARD_${ciclo.situacao}` };
  }
  if (new Date(agora).getTime() >= fimPrazo.getTime()) return { status: 'VENCEU', em: fimPrazo.toISOString(), motivo: null };
  return { status: 'ABERTA', em: null, motivo: null };
}

function resumoAssumido(promessas) {
  const n = (...st) => promessas.filter(p => st.includes(p.status)).length;
  return {
    total: promessas.filter(p => p.status !== 'CANCELADA').length,
    andaram: n('ANDOU', 'ANDOU_ATRASO'), comAtraso: n('ANDOU_ATRASO'), noPrazo: n('ABERTA'),
    venceram: n('VENCEU'), repassados: n('REPASSADA', 'ATENDIDA')
  };
}

// ---------- ciência ----------
const DIA_RE = /^\d{4}-\d{2}-\d{2}$/;

function validarCiencia({ cards, respostas = [], hoje, setoresValidos = [], setoresProprios = [] }) {
  const pendentes = cards.filter(c => c.estado === 'PENDENTE');
  const porCard = new Map((Array.isArray(respostas) ? respostas : []).map(r => [trim(r && r.cardId), r || {}]));
  const ate = somarDias(hoje, 30);
  const promessas = [];
  for (const c of pendentes) {
    const r = porCard.get(trim(c.cardId)) || {};
    const acao = trim(r.acao).toUpperCase();
    const nome = `"${trim(c.titulo) || c.cardId}"`;
    const obs = trim(r.obs).slice(0, 500) || null;
    if (ACOES_COM_PRAZO.includes(acao)) {
      const prazo = trim(r.prazo);
      if (!DIA_RE.test(prazo) || prazo < hoje || prazo > ate) {
        return { ok: false, erro: `O prazo de ${nome} deve ficar entre hoje e ${ddmm(ate)}.` };
      }
      promessas.push({ cardId: trim(c.cardId), acao, prazo, setorDestino: null, obs });
    } else if (acao === 'REPASSAR') {
      const destino = trim(r.setorDestino);
      if (!setoresValidos.includes(destino)) return { ok: false, erro: `Escolha a área que precisa agir em ${nome}.` };
      if (setoresProprios.includes(destino)) return { ok: false, erro: `${nome}: o repasse é para outra área, não para a sua.` };
      promessas.push({ cardId: trim(c.cardId), acao, prazo: null, setorDestino: destino, obs });
    } else {
      return { ok: false, erro: `Escolha uma ação para ${nome}.` };
    }
  }
  const tipo = pendentes.length ? 'COMPLETA' : cards.some(c => c.estado === 'ASSUMIDO') ? 'SEM_CARDS_PROPRIOS' : 'SEM_CARDS';
  return { ok: true, tipo, promessas };
}

// ---------- parâmetros dos templates (ordem aprovada na Meta) ----------
const primeiroNome = (nome) => {
  const p = trim(nome).split(/\s+/)[0] || '';
  return p ? p[0].toUpperCase() + p.slice(1).toLowerCase() : '';
};
const listaDeSetores = (s) => (s.length <= 1 ? (s[0] || '') : `${s.slice(0, -1).join(', ')} e ${s[s.length - 1]}`);

function parametros(tipo, { nome, setores = [], mesNome, dataAviso, numeros = {}, link }) {
  const n = (v) => String(Number(v || 0));
  const quem = primeiroNome(nome), onde = listaDeSetores(setores);
  if (tipo === 'semanal') return [quem, onde, n(numeros.abertos), n(numeros.atrasados), n(numeros.expirados), link];
  if (tipo === 'fechamento') return [quem, mesNome, onde, n(numeros.concluidos), n(numeros.atrasados), n(numeros.expirados), link];
  if (tipo === 'lembrete') return [quem, dataAviso, onde, link];
  throw new Error(`Template desconhecido: ${tipo}`);
}

module.exports = {
  // calendário
  diaUtil, proximoDiaUtil, cicloDaSemana, ehFechamento, diaDoLembrete, periodos,
  somarDias, diaEm, meiaNoite, ddmm, nomeDoMes, MESES, diaDe,
  // números, cards, promessas, ciência, mensagens
  numerosDoSetor, setoresDoCard, aberto, escolherCards, avaliarPromessa, resumoAssumido, validarCiencia, parametros,
  primeiroNome, listaDeSetores, ACOES_COM_PRAZO,
  trim
};
