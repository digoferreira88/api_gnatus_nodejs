// services/painelRegua.js — regras da contagem dos cards por gestor (Gestão à
// Vista). Funções puras: recebem duas leituras do Pipefy e dizem o que aconteceu
// com cada card. Quem grava é services/painelReguaGravar.js.
//
// Só entra na conta card criado a partir da data de início (padrão 01/12/2026).
//
// Eventos: ENTROU, MUDOU_FASE, MUDOU_RESP, ATRASOU, EXPIROU, CONCLUIU, SAIU, VOLTOU
// Situação do ciclo: ABERTO, CONCLUIDO, EXCLUIDO (apagado no Pipefy), SAIU (sumiu
// e o Pipefy não disse por quê), FORA (foi para um pipe que o painel não olha)

const trim = (v) => String(v == null ? '' : v).trim();
const iso = (v) => (v == null || v === '' ? null : new Date(v).toISOString());
const ms = (v) => new Date(v).getTime();

const SEM_SETOR = '(SEM SETOR)';
const SEM_RESP = '(SEM RESPONSÁVEL)';

// Meia-noite de Brasília do dia informado (o Brasil não tem horário de verão)
const inicioDaRegua = (dia) => new Date(`${dia}T00:00:00-03:00`);

function situacaoDe(c, em) {
  if (c.expired === true || (c.due_date && ms(c.due_date) < em.getTime())) return 'EXPIRADO';
  return c.late === true ? 'ATRASADO' : 'NO_PRAZO';
}

const nomesDe = (c) => [...new Set((c.assignees || []).map(a => trim(a.name)).filter(Boolean))];
const mesmaLista = (a, b) => a.length === b.length && [...a].sort().join('\n') === [...b].sort().join('\n');

// Entrou na fase há `current_phase_age` segundos. Só vale se cair entre as duas
// leituras; fora disso (relógio, card que voltou à fase) fica a hora da leitura.
function horaDaFase(c, antes, lidoEm) {
  if (c.current_phase_age == null) return lidoEm.toISOString();
  const t = lidoEm.getTime() - Number(c.current_phase_age) * 1000;
  return new Date(t > ms(antes.visto_em) && t <= lidoEm.getTime() ? t : lidoEm).toISOString();
}

// Venceu pela data: o dia certo é o do vencimento, não o da leitura (o fim de
// semana só é lido na segunda). Nunca antes de o card existir.
function horaQueExpirou(c, lidoEm) {
  if (!c.due_date || ms(c.due_date) > lidoEm.getTime()) return lidoEm.toISOString();
  return new Date(Math.max(ms(c.due_date), ms(c.createdAt))).toISOString();
}

// A fase é a mesma se o id for o mesmo: renomear a fase no Pipefy não move card
const outraFase = (antes, faseId, fase) =>
  (antes.fase_id && faseId ? trim(antes.fase_id) !== faseId : trim(antes.fase) !== fase);

// O que mudou no pipe entre a leitura gravada (`anteriores`, linhas de
// tab_painel_card_ciclo) e a de agora (`cards`, só os abertos).
function compararPipe({ pipeId, lidoEm, inicio, cards, anteriores }) {
  const eventos = [], ciclos = [];
  const porId = new Map(anteriores.map(a => [trim(a.card_id), a]));
  const lidos = new Set();

  for (const c of cards) {
    const id = trim(c.id);
    if (lidos.has(id)) continue;   // a paginação pode repetir card que mudou de lugar
    lidos.add(id);
    if (!c.createdAt || ms(c.createdAt) < inicio.getTime()) continue;
    const antes = porId.get(id);
    if (antes && ms(antes.visto_em) >= lidoEm.getTime()) continue;

    const resp = nomesDe(c);
    const fase = trim(c.fase), faseId = trim(c.faseId) || null;
    const sit = situacaoDe(c, lidoEm);
    const add = (tipo, em, de = null, para = null) =>
      eventos.push({ card_id: id, pipe_id: pipeId, tipo, em, de, para, responsaveis: resp });

    const mudouFase = !!antes && (outraFase(antes, faseId, fase) || trim(antes.pipe_id) !== pipeId);
    if (!antes) add('ENTROU', iso(c.createdAt), null, fase);
    else if (antes.situacao !== 'ABERTO') add('VOLTOU', lidoEm.toISOString(), antes.situacao, fase);
    if (mudouFase) add('MUDOU_FASE', horaDaFase(c, antes, lidoEm), trim(antes.fase), fase);
    if (antes && !mesmaLista(antes.responsaveis || [], resp)) {
      add('MUDOU_RESP', lidoEm.toISOString(), antes.responsaveis || [], resp);
    }

    const ciclo = {
      card_id: id, pipe_id: pipeId, titulo: trim(c.title).slice(0, 300), fase, fase_id: faseId, responsaveis: resp,
      vencimento: iso(c.due_date), criado_em: iso(c.createdAt), situacao: 'ABERTO',
      atrasado: sit === 'ATRASADO', expirado: sit === 'EXPIRADO', fase_vencida: c.late === true,
      atrasou_em: iso(antes?.atrasou_em), atrasou_resp: antes?.atrasou_resp || null,
      expirou_em: iso(antes?.expirou_em), expirou_resp: antes?.expirou_resp || null,
      sumiu_em: null, concluido_em: null, concluido_no_prazo: null, encerrado_em: null,
      origem: antes?.origem || 'LEITURA', visto_em: lidoEm.toISOString()
    };
    // O prazo é da fase: atrasar de novo em outra fase é outro atraso. Compara com o
    // sinal da fase, não com `atrasado`: prorrogar o vencimento de um card expirado
    // o traz de volta a atrasado, e isso não é atraso novo.
    if (ciclo.atrasado && (!antes?.fase_vencida || mudouFase)) {
      const em = lidoEm.toISOString();
      add('ATRASOU', em, null, fase);
      if (!ciclo.atrasou_em) { ciclo.atrasou_em = em; ciclo.atrasou_resp = resp; }
    }
    if (ciclo.expirado && !antes?.expirado) {
      const em = horaQueExpirou(c, lidoEm);
      add('EXPIROU', em, null, fase);
      if (!ciclo.expirou_em) { ciclo.expirou_em = em; ciclo.expirou_resp = resp; }
    }
    ciclos.push(ciclo);
  }

  const sumidos = anteriores
    .filter(a => trim(a.pipe_id) === pipeId && a.situacao === 'ABERTO'
      && ms(a.visto_em) < lidoEm.getTime() && !lidos.has(trim(a.card_id)))
    .map(a => trim(a.card_id));
  return { eventos, ciclos, sumidos };
}

const NAO_EXISTE = /couldn'?t find|not[ _]found|n[ãa]o encontrad/i;

// Card concluído em `fim`: quando passou do vencimento, ou null se fechou no prazo
function horaDoVencimento(c, fim) {
  if (c.due_date && ms(c.due_date) < ms(fim)) return new Date(Math.max(ms(c.due_date), ms(c.createdAt))).toISOString();
  return c.expired === true ? fim : null;
}

// O card sumiu da leitura: o que o Pipefy diz dele. `alvos` = pipes do painel.
function resolverSumido({ ciclo, resposta, alvos, em }) {
  const agora = em.toISOString();
  const { card, erro } = resposta;
  const antes = ciclo.responsaveis || [];
  const evento = (tipo, quando, de, para, responsaveis) =>
    ({ card_id: trim(ciclo.card_id), pipe_id: trim(ciclo.pipe_id), tipo, em: quando, de, para, responsaveis });
  const encerrar = (situacao) => ({
    ciclo: { ...ciclo, situacao, sumiu_em: null, encerrado_em: agora },
    eventos: [evento('SAIU', agora, trim(ciclo.fase), situacao, antes)]
  });

  if (!card) return encerrar(NAO_EXISTE.test(erro || '') ? 'EXCLUIDO' : 'SAIU');
  if (card.done === true) {
    const fim = iso(card.finished_at) || agora;
    const venc = card.due_date || ciclo.vencimento;
    const fase = trim(card.current_phase?.name) || trim(ciclo.fase);
    const informados = nomesDe(card);
    const resp = informados.length ? informados : antes;   // o card pode ter mudado de mão antes de fechar
    const expirou = ciclo.expirado ? null : horaDoVencimento({ ...card, due_date: venc, createdAt: ciclo.criado_em }, fim);
    const eventos = [];
    if (!mesmaLista(antes, resp)) eventos.push(evento('MUDOU_RESP', fim, antes, resp, resp));
    if (expirou) eventos.push(evento('EXPIROU', expirou, null, trim(ciclo.fase), resp));
    eventos.push(evento('CONCLUIU', fim, trim(ciclo.fase), fase, resp));
    return {
      ciclo: {
        ...ciclo, situacao: 'CONCLUIDO', sumiu_em: null, fase, fase_id: trim(card.current_phase?.id) || null, responsaveis: resp,
        vencimento: iso(venc), expirado: ciclo.expirado || !!expirou,
        expirou_em: iso(ciclo.expirou_em) || expirou, expirou_resp: ciclo.expirou_resp || (expirou ? resp : null),
        concluido_em: fim, encerrado_em: fim, concluido_no_prazo: !ciclo.expirado && !expirou
      },
      eventos
    };
  }
  // Mudou de lugar no meio da leitura: a próxima pega
  if (alvos.has(trim(card.pipe?.id))) return { ciclo: { ...ciclo, sumiu_em: null }, eventos: [] };
  return encerrar('FORA');
}

// Card que já estava concluído quando a gravação começou: o ciclo inteiro de uma vez.
// Atraso de fase não dá para saber depois de concluído; vencimento, sim.
function cicloConcluido({ card: c, pipeId, em }) {
  const resp = nomesDe(c);
  const fase = trim(c.current_phase?.name);
  const fim = iso(c.finished_at) || iso(c.updated_at) || em.toISOString();
  const expirou = horaDoVencimento(c, fim);
  const ev = (tipo, quando, para) => ({ card_id: trim(c.id), pipe_id: pipeId, tipo, em: quando, de: null, para, responsaveis: resp });
  return {
    ciclo: {
      card_id: trim(c.id), pipe_id: pipeId, titulo: trim(c.title).slice(0, 300), fase, fase_id: trim(c.current_phase?.id) || null, responsaveis: resp,
      vencimento: iso(c.due_date), criado_em: iso(c.createdAt), situacao: 'CONCLUIDO',
      atrasado: false, expirado: !!expirou, fase_vencida: false,
      atrasou_em: null, atrasou_resp: null, expirou_em: expirou, expirou_resp: expirou ? resp : null,
      sumiu_em: null, concluido_em: fim, concluido_no_prazo: !expirou, encerrado_em: fim, origem: 'CARGA', visto_em: em.toISOString()
    },
    eventos: [ev('ENTROU', iso(c.createdAt), null), ...(expirou ? [ev('EXPIROU', expirou, null)] : []), ev('CONCLUIU', fim, fase)]
  };
}

// Fila de agora por total, pipe, setor e pessoa. Card conta 1x por setor distinto
// dos responsáveis, a mesma regra do painel.
function montarFoto({ ciclos, setorPorUsuario, nomePipe }) {
  const acc = new Map();
  const linha = (tipo, chave, nome) => {
    const k = `${tipo}|${chave}`;
    if (!acc.has(k)) acc.set(k, { tipo, chave, nome, abertos: 0, no_prazo: 0, atrasados: 0, expirados: 0 });
    return acc.get(k);
  };
  linha('total', '*', 'TOTAL');
  for (const c of ciclos) {
    const campo = c.expirado ? 'expirados' : c.atrasado ? 'atrasados' : 'no_prazo';
    const somar = (tipo, chave, nome) => { const l = linha(tipo, chave, nome); l.abertos++; l[campo]++; };
    const resp = c.responsaveis || [];
    const setores = [...new Set(resp.map(n => setorPorUsuario.get(n)).filter(Boolean))];
    somar('total', '*', 'TOTAL');
    somar('pipe', c.pipe_id, nomePipe.get(c.pipe_id) || c.pipe_id);
    (setores.length ? setores : [SEM_SETOR]).forEach(s => somar('setor', s, s));
    (resp.length ? resp : [SEM_RESP]).forEach(n => somar('pessoa', n, n));
  }
  return [...acc.values()];
}

module.exports = { inicioDaRegua, situacaoDe, compararPipe, resolverSumido, cicloConcluido, montarFoto, SEM_SETOR, SEM_RESP };
