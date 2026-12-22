// Painel da diretoria dos avisos aos gestores (Gestão à Vista, Entrega 3, perm 10005).
// Só lê: quem recebeu, abriu e deu ciência, e se os cards que cada gestor assumiu
// andaram. Os números de um gestor são a soma dos avisos dele, um a um.
//
// Aviso de teste fica fora de todas as contas; o modo "teste" mostra só os testes.

const A = require('./painelAviso');
const Regua = require('./painelRegua');
const Gravar = require('./painelAvisoGravar');

const { trim } = A;
const ms = (v) => new Date(v).getTime();
const iso = (v) => (v ? new Date(v).toISOString() : null);
const umaCasa = (n) => Math.round(n * 10) / 10;
const porId = (a, b) => String(a).localeCompare(String(b), undefined, { numeric: true });

// ---------- regras ----------
// "Enviado" = aceito pela Suri; aberto ou com ciência também conta como recebido
// (a Suri pode aceitar e nos responder erro). Sem ciência, o aviso só fica
// "pendente" para a diretoria depois do lembrete, ou passado o dia dele e 48 h do
// envio (aviso reenviado tarde não vira pendente na hora); antes disso, "aguardando".
const recebido = (a) => a.status === 'ENVIADO' || !!a.aberto_em || !!a.ciencia_em;
function estadoDoAviso(a, { agora = new Date(), feriados = [] } = {}) {
  if (a.ciencia_em) return 'CIENTE';
  if (!recebido(a)) return a.status === 'PENDENTE' || a.status === 'ENVIANDO' ? 'NA_FILA' : 'NAO_SAIU';
  if (a.lembrete_status === 'ENVIADO') return 'PENDENTE';
  const desde = a.enviado_em || a.aberto_em;
  const passou48h = !!desde && ms(agora) - ms(desde) >= 48 * 3600 * 1000;
  if (passou48h && A.diaEm(agora) > A.diaDoLembrete(A.diaDe(a.ciclo), feriados)) return 'PENDENTE';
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
      id: Number(a.id), ciclo: A.diaDe(a.ciclo), tipo: a.tipo, estado: estadoDoAviso(a, ctx), enviado: recebido(a),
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
// o card ter quem cobre. Também o card repassado ("depende de outra área") a um
// setor que ficou sem gestor: some da lista de quem repassou e não chega a ninguém.
function semGestor({ ciclos = [], repasses = [], setorPorUsuario = new Map(), setoresComGestor = [], inicio, pipes = new Map() }) {
  const comGestor = new Set(setoresComGestor.map(trim));
  const cards = [];
  const item = (c, responsaveis, setores, motivo, extra = {}) => ({
    cardId: trim(c.card_id), titulo: trim(c.titulo), pipe: pipes.get(trim(c.pipe_id)) || trim(c.pipe_id),
    situacao: c.expirado ? 'EXPIRADO' : c.atrasado ? 'ATRASADO' : 'NO_PRAZO', responsaveis, setores, motivo,
    link: `https://app.pipefy.com/open-cards/${trim(c.card_id)}`, repassadoPor: null, ...extra
  });
  const naConta = new Map();
  for (const c of ciclos) {
    if (!A.aberto(c) || (inicio && ms(c.criado_em) < ms(inicio))) continue;
    naConta.set(trim(c.card_id), c);
    const responsaveis = (c.responsaveis || []).map(trim).filter(Boolean);
    const setores = A.setoresDoCard({ responsaveis }, setorPorUsuario).sort();
    if (setores.some(s => comGestor.has(s))) continue;
    cards.push(item(c, responsaveis, setores, !responsaveis.length ? 'SEM_RESPONSAVEL' : !setores.length ? 'RESPONSAVEL_SEM_SETOR' : 'SETOR_SEM_GESTOR'));
  }
  for (const r of repasses) {
    const c = naConta.get(trim(r.card_id));
    const destino = trim(r.setor_destino);
    if (!c || comGestor.has(destino) || cards.some(x => x.cardId === trim(r.card_id))) continue;
    cards.push(item(c, (c.responsaveis || []).map(trim).filter(Boolean), [destino], 'REPASSE_SEM_GESTOR', { repassadoPor: trim(r.gestor_nome) }));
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
    contagem: {
      semResponsavel: motivo('SEM_RESPONSAVEL'), responsavelSemSetor: motivo('RESPONSAVEL_SEM_SETOR'),
      setorSemGestor: motivo('SETOR_SEM_GESTOR'), repasseSemGestor: motivo('REPASSE_SEM_GESTOR')
    },
    pessoasSemSetor: contar(cards.flatMap(c => c.responsaveis.filter(n => !setorPorUsuario.get(n)))).map(([nome, n]) => ({ nome, cards: n })),
    setoresSemGestor: contar(cards.flatMap(c => c.setores)).map(([setor, n]) => ({ setor, cards: n })),
    cards
  };
}

// ---------- período ----------
const DIA_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_DIAS = 400;
const diaReal = (d) => DIA_RE.test(d) && !Number.isNaN(new Date(`${d}T12:00:00Z`).getTime())
  && new Date(`${d}T12:00:00Z`).toISOString().slice(0, 10) === d;

// Padrão: as últimas 8 semanas até hoje (Brasília).
function periodoValido({ de, ate } = {}, agora = new Date()) {
  ate = trim(ate) || A.diaEm(agora);
  de = trim(de) || (diaReal(ate) ? A.somarDias(ate, -55) : '');
  if (!diaReal(de) || !diaReal(ate)) return { ok: false, erro: 'Período inválido: use datas no formato AAAA-MM-DD.' };
  if (de > ate) return { ok: false, erro: 'A data inicial deve ser anterior à final.' };
  if (A.somarDias(de, MAX_DIAS) < ate) return { ok: false, erro: `Escolha um período de até ${MAX_DIAS} dias.` };
  return { ok: true, de, ate };
}

// ---------- banco ----------
const COLUNAS = `id, ciclo, tipo, gestor_id, gestor_nome, setores, status, enviado_em, aberto_em, aberturas,
  ciencia_em, ciencia_tipo, lembrete_status`;

async function carregarDiretoria(Pg, { de, ate, teste = false, agora = new Date() } = {}) {
  const per = periodoValido({ de, ate }, agora);
  if (!per.ok) return { erro: per.erro };
  teste = !!teste;
  const cfg = await Gravar.lerConfig(Pg);
  const inicio = Regua.inicioDaRegua(cfg.reguaInicio);
  const semanas = (await Pg.connectAndQuery(`
    SELECT DISTINCT ciclo FROM tab_painel_aviso WHERE teste = @teste AND ciclo <= @ate::date ORDER BY ciclo DESC LIMIT 8`,
  { teste, ate: per.ate })).map(r => A.diaDe(r.ciclo)).reverse();
  const desde = semanas.length && semanas[0] < per.de ? semanas[0] : per.de;
  const limite48h = new Date(new Date(agora).getTime() - 48 * 3600 * 1000);

  const [avisos, promessas, historico, ciclos, usuarios, comGestor, pipes, leitura, repasses] = await Promise.all([
    Pg.connectAndQuery(`SELECT ${COLUNAS} FROM tab_painel_aviso WHERE teste = @teste AND ciclo BETWEEN @desde::date AND @ate::date`,
      { teste, desde, ate: per.ate }),
    Pg.connectAndQuery(`
      SELECT p.aviso_id, p.status FROM tab_painel_aviso_promessa p JOIN tab_painel_aviso a ON a.id = p.aviso_id
       WHERE a.teste = @teste AND a.ciclo BETWEEN @de::date AND @ate::date`, { teste, de: per.de, ate: per.ate }),
    Pg.connectAndQuery(`
      SELECT gestor_id,
             COUNT(*) FILTER (WHERE status = 'ENVIADO' AND enviado_em < @limite) AS enviados,
             COUNT(*) FILTER (WHERE aberto_em IS NOT NULL) AS abertos
        FROM tab_painel_aviso WHERE teste = @teste GROUP BY gestor_id`, { teste, limite: limite48h }),
    Pg.connectAndQuery(`
      SELECT card_id, pipe_id, titulo, responsaveis, situacao, sumiu_em, criado_em, atrasado, expirado
        FROM tab_painel_card_ciclo WHERE situacao = 'ABERTO' AND sumiu_em IS NULL AND criado_em >= @inicio`, { inicio }),
    Pg.connectAndQuery(`SELECT u.usuario_nome, s.nome AS setor FROM tab_painel_usuario_setor u JOIN tab_painel_setor s ON s.id = u.setor_id`, {}),
    Pg.connectAndQuery(Gravar.SETORES_COM_GESTOR, {}),
    Pg.connectAndQuery(`SELECT pipe_id, nome FROM tab_painel_pipefy_pipe`, {}),
    Gravar.ultimaLeitura(Pg),
    Pg.connectAndQuery(`SELECT card_id, setor_destino, gestor_nome FROM tab_painel_aviso_promessa WHERE NOT teste AND status = 'REPASSADA'`, {})
  ]);
  const nasSemanas = new Set(semanas);
  return {
    periodo: { de: per.de, ate: per.ate }, teste, semanas, avisosAtivos: cfg.ativo,
    ultimaLeitura: leitura ? new Date(leitura.lidoEm).toISOString() : null,
    gestores: linhasDosGestores({
      avisos: avisos.filter(a => A.diaDe(a.ciclo) >= per.de), avisosSemanas: avisos.filter(a => nasSemanas.has(A.diaDe(a.ciclo))),
      promessas, semanas, agora, feriados: cfg.feriados,
      historico: new Map(historico.map(h => [trim(h.gestor_id), { enviadosHa48h: Number(h.enviados), abertos: Number(h.abertos) }]))
    }),
    semGestor: semGestor({
      ciclos, repasses, inicio, setoresComGestor: comGestor.map(s => trim(s.nome)),
      setorPorUsuario: new Map(usuarios.map(u => [trim(u.usuario_nome), trim(u.setor)])),
      pipes: new Map(pipes.map(p => [trim(p.pipe_id), trim(p.nome)]))
    })
  };
}

// O aviso como o gestor viu (números guardados no envio, cards como foram
// listados) com o que ele registrou e o resultado de agora. Não conta abertura.
async function avisoDaDiretoria(Pg, id, agora = new Date()) {
  const n = Number(id);
  if (!Number.isInteger(n) || n <= 0) return null;
  const [a] = await Pg.connectAndQuery(`SELECT * FROM tab_painel_aviso WHERE id = @id`, { id: n });
  if (!a) return null;
  const cfg = await Gravar.lerConfig(Pg);
  const [cards, proms] = await Promise.all([
    Pg.connectAndQuery(`SELECT * FROM tab_painel_aviso_card WHERE aviso_id = @id ORDER BY ordem`, { id: n }),
    a.teste
      ? Pg.connectAndQuery(`SELECT * FROM tab_painel_aviso_promessa WHERE aviso_id = @id`, { id: n })
      : Pg.connectAndQuery(`
          SELECT p.* FROM tab_painel_aviso_promessa p
           WHERE NOT p.teste AND p.ciclo = @ciclo::date
             AND p.card_id IN (SELECT card_id FROM tab_painel_aviso_card WHERE aviso_id = @id)`, { id: n, ciclo: A.diaDe(a.ciclo) })
  ]);
  const { cards: _lista, ...dados } = a.dados || {};
  return {
    aviso: {
      id: n, tipo: a.tipo, ciclo: A.diaDe(a.ciclo), mesRef: a.mes_ref ? A.diaDe(a.mes_ref) : null, teste: a.teste,
      gestor: A.primeiroNome(a.gestor_nome), gestorNome: trim(a.gestor_nome), setores: a.setores || [], dados,
      estado: estadoDoAviso(a, { agora, feriados: cfg.feriados }), status: a.status, erro: a.erro || null,
      enviadoEm: iso(a.enviado_em), abertoEm: iso(a.aberto_em), aberturas: Number(a.aberturas || 0),
      lembrete: a.lembrete_status ? { status: a.lembrete_status, em: iso(a.lembrete_em) } : null,
      ciencia: a.ciencia_em ? { em: iso(a.ciencia_em), tipo: a.ciencia_tipo } : null
    },
    cards: cards.map(c => {
      const cid = trim(c.card_id);
      const minha = proms.find(p => trim(p.card_id) === cid && Number(p.aviso_id) === n);
      const outra = proms.find(p => trim(p.card_id) === cid && Number(p.aviso_id) !== n);
      const p = minha || outra;
      return {
        cardId: cid, titulo: trim(c.titulo), setor: trim(c.setor), situacao: c.situacao, dias: c.dias, responsaveis: c.responsaveis || [],
        repassadoPor: c.repassado_por || null, prometidoPara: c.prometido_para ? A.diaDe(c.prometido_para) : null,
        link: `https://app.pipefy.com/open-cards/${cid}`,
        assumidoPor: !minha && outra ? trim(outra.gestor_nome) : null,
        promessa: p ? {
          acao: p.acao, prazo: p.prazo ? A.diaDe(p.prazo) : null, setorDestino: p.setor_destino || null, obs: p.obs || null,
          status: p.status, resolvidaEm: iso(p.resolvida_em), resolvidaDia: p.resolvida_em ? A.diaEm(p.resolvida_em) : null,
          gestor: trim(p.gestor_nome), propria: !!minha
        } : null
      };
    })
  };
}

module.exports = { estadoDoAviso, contasDoAviso, linhasDosGestores, semGestor, periodoValido, carregarDiretoria, avisoDaDiretoria };
