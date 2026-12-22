// Painel da diretoria dos avisos aos gestores (Gestão à Vista, Entrega 3, perm 10005).
// Só lê: quem recebeu, abriu e deu ciência, e se os cards que cada gestor assumiu
// andaram. Os números de um gestor são a soma dos avisos dele, um a um.
//
// Aviso de teste fica fora de todas as contas; o modo "teste" mostra só os testes.

const A = require('./painelAviso');

const { trim } = A;
const ms = (v) => new Date(v).getTime();
const iso = (v) => (v ? new Date(v).toISOString() : null);
const umaCasa = (n) => Math.round(n * 10) / 10;
const porId = (a, b) => String(a).localeCompare(String(b), undefined, { numeric: true });

// ---------- regras ----------
// "Enviado" = aceito pela Suri. Sem ciência, o aviso só fica "pendente" para a
// diretoria depois do lembrete (ou do dia dele); antes disso está "aguardando".
function estadoDoAviso(a, { agora = new Date(), feriados = [] } = {}) {
  if (a.status === 'ERRO' || a.status === 'SEM_WHATSAPP') return 'NAO_SAIU';
  if (a.status === 'PENDENTE' || a.status === 'ENVIANDO') return 'NA_FILA';
  if (a.ciencia_em) return 'CIENTE';
  if (a.lembrete_status === 'ENVIADO' || A.diaEm(agora) > A.diaDoLembrete(A.diaDe(a.ciclo), feriados)) return 'PENDENTE';
  return 'AGUARDANDO';
}

// Promessas de um aviso. CANCELADA (card excluído, saiu, resolvido antes da
// ciência) fica fora, como na página do gestor; as outras colunas somam os assumidos.
function contasDoAviso(promessas = []) {
  const n = (...st) => promessas.filter(p => st.includes(p.status)).length;
  const c = {
    andaramNoPrazo: n('ANDOU'), andaramComAtraso: n('ANDOU_ATRASO'), venceram: n('VENCEU'),
    aindaNoPrazo: n('ABERTA'), repassados: n('REPASSADA', 'ATENDIDA')
  };
  return { assumidos: Object.values(c).reduce((s, v) => s + v, 0), ...c };
}
const CONTAS = Object.keys(contasDoAviso());

const ORDEM = { PENDENTE: 0, NAO_SAIU: 1, AGUARDANDO: 2, NA_FILA: 3, CIENTE: 4 };
const media = (v) => (v.length ? umaCasa(v.reduce((s, x) => s + x, 0) / v.length) : null);

// Uma linha por gestor com avisos no período. avisosSemanas alimenta a evolução
// (as 8 semanas podem passar do período escolhido). historico: por gestor,
// { enviadosHa48h, abertos } em todo o histórico, para o selo "conferir número".
function linhasDosGestores({ avisos = [], avisosSemanas = avisos, promessas = [], semanas = [], historico = new Map(), agora = new Date(), feriados = [] }) {
  const ctx = { agora, feriados };
  const promDe = new Map();
  for (const p of promessas) {
    const k = Number(p.aviso_id);
    if (!promDe.has(k)) promDe.set(k, []);
    promDe.get(k).push(p);
  }
  const maisNovo = (a, b) => A.diaDe(b.ciclo).localeCompare(A.diaDe(a.ciclo)) || Number(b.id) - Number(a.id);
  const linhaDoAviso = (a) => {
    const horas = a.ciencia_em && a.enviado_em ? umaCasa(Math.max(0, ms(a.ciencia_em) - ms(a.enviado_em)) / 3600000) : null;
    return {
      id: Number(a.id), ciclo: A.diaDe(a.ciclo), tipo: a.tipo, estado: estadoDoAviso(a, ctx), enviado: a.status === 'ENVIADO',
      enviadoEm: iso(a.enviado_em), abertoEm: iso(a.aberto_em), aberturas: Number(a.aberturas || 0),
      cienciaEm: iso(a.ciencia_em), cienciaTipo: a.ciencia_tipo || null, horasAteCiencia: horas,
      ...contasDoAviso(promDe.get(Number(a.id)) || [])
    };
  };

  const porGestor = new Map();
  for (const a of avisos) {
    const g = trim(a.gestor_id);
    if (!porGestor.has(g)) porGestor.set(g, []);
    porGestor.get(g).push(a);
  }
  const linhas = [];
  for (const [gestorId, seus] of porGestor) {
    const lista = [...seus].sort(maisNovo);
    const itens = lista.map(linhaDoAviso);
    const conta = (f) => itens.filter(f).length;
    const soma = (k) => itens.reduce((s, x) => s + x[k], 0);
    const doGestor = avisosSemanas.filter(a => trim(a.gestor_id) === gestorId).sort(maisNovo);
    const h = historico.get(gestorId);
    linhas.push({
      gestorId, nome: trim(lista[0].gestor_nome), setores: lista[0].setores || [],
      avisos: itens,
      enviados: conta(x => x.enviado), abriram: conta(x => !!x.abertoEm), ciencias: conta(x => !!x.cienciaEm),
      pendentes: conta(x => x.estado === 'PENDENTE'),
      horasAteCiencia: media(itens.map(x => x.horasAteCiencia).filter(v => v != null)),
      ...Object.fromEntries(CONTAS.map(k => [k, soma(k)])),
      conferirNumero: !!h && h.enviadosHa48h > 0 && h.abertos === 0,
      semanas: semanas.map(ciclo => {
        const a = doGestor.find(x => A.diaDe(x.ciclo) === ciclo);
        return { ciclo, estado: a ? estadoDoAviso(a, ctx) : null };
      }),
      ultimoEstado: itens[0].estado
    });
  }
  return linhas.sort((a, b) => ORDEM[a.ultimoEstado] - ORDEM[b.ultimoEstado] || b.pendentes - a.pendentes
    || a.nome.localeCompare(b.nome, 'pt-BR'));
}

// Cards abertos na conta que ninguém pode cobrar: sem responsável, responsável
// sem setor no painel, ou setor sem gestor ativo. Basta um setor com gestor para
// o card ter quem cobre.
function semGestor({ ciclos = [], setorPorUsuario = new Map(), setoresComGestor = [], inicio, pipes = new Map() }) {
  const comGestor = new Set(setoresComGestor.map(trim));
  const cards = [];
  for (const c of ciclos) {
    if (!A.aberto(c) || (inicio && ms(c.criado_em) < ms(inicio))) continue;
    const responsaveis = (c.responsaveis || []).map(trim).filter(Boolean);
    const setores = A.setoresDoCard({ responsaveis }, setorPorUsuario).sort();
    if (setores.some(s => comGestor.has(s))) continue;
    cards.push({
      cardId: trim(c.card_id), titulo: trim(c.titulo), pipe: pipes.get(trim(c.pipe_id)) || trim(c.pipe_id),
      situacao: c.expirado ? 'EXPIRADO' : c.atrasado ? 'ATRASADO' : 'NO_PRAZO', responsaveis, setores,
      motivo: !responsaveis.length ? 'SEM_RESPONSAVEL' : !setores.length ? 'RESPONSAVEL_SEM_SETOR' : 'SETOR_SEM_GESTOR',
      link: `https://app.pipefy.com/open-cards/${trim(c.card_id)}`
    });
  }
  const rank = { EXPIRADO: 0, ATRASADO: 1, NO_PRAZO: 2 };
  cards.sort((a, b) => rank[a.situacao] - rank[b.situacao] || porId(a.cardId, b.cardId));

  const contar = (pares) => {
    const m = new Map();
    pares.forEach(k => m.set(k, (m.get(k) || 0) + 1));
    return [...m].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'pt-BR'));
  };
  const motivo = (m) => cards.filter(c => c.motivo === m).length;
  return {
    contagem: { semResponsavel: motivo('SEM_RESPONSAVEL'), responsavelSemSetor: motivo('RESPONSAVEL_SEM_SETOR'), setorSemGestor: motivo('SETOR_SEM_GESTOR') },
    pessoasSemSetor: contar(cards.flatMap(c => c.responsaveis.filter(n => !setorPorUsuario.get(n)))).map(([nome, n]) => ({ nome, cards: n })),
    setoresSemGestor: contar(cards.flatMap(c => c.setores)).map(([setor, n]) => ({ setor, cards: n })),
    cards
  };
}

module.exports = { estadoDoAviso, contasDoAviso, linhasDosGestores, semGestor };
