// Regras da contagem dos cards por gestor (services/painelRegua.js): o que aconteceu
// com cada card entre duas leituras do Pipefy. Funções puras, sem banco nem Pipefy.
const test = require('node:test');
const assert = require('node:assert/strict');
const Regua = require('../services/painelRegua');

const INICIO = Regua.inicioDaRegua('2026-12-01');
const L1 = new Date('2026-12-10T09:00:00Z');
const L2 = new Date('2026-12-10T15:00:00Z');

// Card como o Pipefy devolve (cardsAbertosDoPipe)
const card = (id, extra = {}) => ({
  id, title: `Card ${id}`, due_date: null, late: false, expired: false,
  createdAt: '2026-12-05T12:00:00Z', assignees: [{ name: 'João' }], fase: 'Triagem', ...extra
});
const comparar = (cards, anteriores = [], lidoEm = L1, pipeId = '10') =>
  Regua.compararPipe({ pipeId, lidoEm, inicio: INICIO, cards, anteriores });
// Ciclo gravado por uma primeira leitura
const lido = (c, em = L1, pipeId = '10') => comparar([c], [], em, pipeId).ciclos;
const tipos = (r) => r.eventos.map(e => e.tipo);
const evento = (r, tipo) => r.eventos.find(e => e.tipo === tipo);

test('a conta começa à meia-noite de Brasília: 30/11 às 22h fica fora, 01/12 às 0h entra', () => {
  const r = comparar([
    card('1', { createdAt: '2026-12-01T01:00:00Z' }),
    card('2', { createdAt: '2026-12-01T03:00:00Z' })
  ]);
  assert.deepEqual(r.ciclos.map(c => c.card_id), ['2']);
  assert.deepEqual(tipos(r), ['ENTROU']);
  assert.equal(r.eventos[0].em, '2026-12-01T03:00:00.000Z');
});

test('situação: expirado vence atrasado, e a data de vencimento vale mesmo sem o sinal do Pipefy', () => {
  assert.equal(Regua.situacaoDe({ late: true, expired: true }, L1), 'EXPIRADO');
  assert.equal(Regua.situacaoDe({ late: true, due_date: '2026-12-10T08:59:00Z' }, L1), 'EXPIRADO');
  assert.equal(Regua.situacaoDe({ late: true, due_date: '2026-12-11T00:00:00Z' }, L1), 'ATRASADO');
  assert.equal(Regua.situacaoDe({ late: false, due_date: null }, L1), 'NO_PRAZO');
});

test('card que já chega atrasado conta para o responsável daquele momento', () => {
  const r = comparar([card('1', { late: true, assignees: [{ name: 'Maria' }] })]);
  assert.deepEqual(tipos(r), ['ENTROU', 'ATRASOU']);
  assert.deepEqual(evento(r, 'ATRASOU').responsaveis, ['Maria']);
  assert.equal(evento(r, 'ATRASOU').em, L1.toISOString());
  assert.equal(r.ciclos[0].atrasou_em, L1.toISOString());
  assert.deepEqual(r.ciclos[0].atrasou_resp, ['Maria']);
});

test('atraso que continua na mesma fase não conta de novo; em outra fase, conta', () => {
  const antes = lido(card('1', { late: true }));
  assert.deepEqual(tipos(comparar([card('1', { late: true })], antes, L2)), []);
  const r = comparar([card('1', { late: true, fase: 'Análise' })], antes, L2);
  assert.deepEqual(tipos(r), ['MUDOU_FASE', 'ATRASOU']);
  assert.equal(r.ciclos[0].atrasou_em, L1.toISOString(), 'a primeira vez não muda');
});

test('card que vence no sábado 30/01 e é lido na segunda 01/02 expira em janeiro', () => {
  const sexta = new Date('2027-01-29T21:00:00Z');
  const segunda = new Date('2027-02-01T09:00:00Z');
  const c = card('1', { createdAt: '2027-01-10T12:00:00Z', due_date: '2027-01-30T18:00:00Z' });
  const r = comparar([c], lido(c, sexta), segunda);
  assert.deepEqual(tipos(r), ['EXPIROU']);
  assert.equal(evento(r, 'EXPIROU').em, '2027-01-30T18:00:00.000Z');
  assert.equal(r.ciclos[0].expirou_em, '2027-01-30T18:00:00.000Z');
});

test('expirado sem data de vencimento usa a hora da leitura', () => {
  const r = comparar([card('1', { expired: true })], lido(card('1')), L2);
  assert.equal(evento(r, 'EXPIROU').em, L2.toISOString());
});

test('vencimento anterior à criação do card não joga o atraso para antes da criação', () => {
  const r = comparar([card('1', { due_date: '2026-11-20T12:00:00Z' })]);
  assert.equal(evento(r, 'EXPIROU').em, '2026-12-05T12:00:00.000Z');
});

test('troca de fase guarda a hora real quando o Pipefy informa há quanto tempo está nela', () => {
  const r = comparar([card('1', { fase: 'Análise', current_phase_age: 3600 })], lido(card('1')), L2);
  const e = evento(r, 'MUDOU_FASE');
  assert.equal(e.em, '2026-12-10T14:00:00.000Z');
  assert.equal(e.de, 'Triagem');
  assert.equal(e.para, 'Análise');
});

test('hora da fase fora do intervalo entre as leituras cai na hora da leitura', () => {
  const r = comparar([card('1', { fase: 'Análise', current_phase_age: 90000 })], lido(card('1')), L2);
  assert.equal(evento(r, 'MUDOU_FASE').em, L2.toISOString());
});

test('troca de responsável guarda quem era e quem ficou; ordem diferente não é troca', () => {
  const antes = lido(card('1', { assignees: [{ name: 'João' }, { name: 'Maria' }] }));
  assert.deepEqual(tipos(comparar([card('1', { assignees: [{ name: 'Maria' }, { name: 'João' }] })], antes, L2)), []);
  const e = evento(comparar([card('1', { assignees: [{ name: 'Ana' }] })], antes, L2), 'MUDOU_RESP');
  assert.deepEqual(e.de, ['João', 'Maria']);
  assert.deepEqual(e.para, ['Ana']);
});

test('card que some da leitura fica a confirmar, sem virar concluído', () => {
  const r = comparar([], lido(card('1')), L2);
  assert.deepEqual(r.sumidos, ['1']);
  assert.deepEqual(r.eventos, []);
  assert.deepEqual(r.ciclos, []);
});

test('card de outro pipe ou já encerrado não é dado como sumido', () => {
  const outro = lido(card('1'), L1, '99');
  const fechado = lido(card('2')).map(c => ({ ...c, situacao: 'CONCLUIDO' }));
  assert.deepEqual(comparar([], [...outro, ...fechado], L2).sumidos, []);
});

test('card concluído que volta a ficar aberto deixa de contar como concluído', () => {
  const antes = lido(card('1')).map(c => ({
    ...c, situacao: 'CONCLUIDO', concluido_em: L1.toISOString(), concluido_no_prazo: true, encerrado_em: L1.toISOString()
  }));
  const r = comparar([card('1')], antes, L2);
  assert.deepEqual(tipos(r), ['VOLTOU']);
  assert.equal(r.ciclos[0].situacao, 'ABERTO');
  assert.equal(r.ciclos[0].concluido_em, null);
  assert.equal(r.ciclos[0].concluido_no_prazo, null);
  assert.equal(r.ciclos[0].encerrado_em, null);
});

test('leitura mais velha que a já gravada é ignorada', () => {
  const r = comparar([card('1', { fase: 'Análise' })], lido(card('1'), L2), L1);
  assert.deepEqual(r, { eventos: [], ciclos: [], sumidos: [] });
});

test('leitura velha também não dá como sumido um card visto depois dela', () => {
  assert.deepEqual(comparar([], lido(card('1'), L2), L1).sumidos, []);
});

test('card movido para outro pipe conta como mudança de fase e troca de pipe', () => {
  const r = comparar([card('1', { fase: 'Entrada' })], lido(card('1'), L1, '99'), L2);
  assert.deepEqual(tipos(r), ['MUDOU_FASE']);
  assert.equal(r.ciclos[0].pipe_id, '10');
});

// ---------- confirmação do card que sumiu ----------
const resolver = (ciclo, resposta) => {
  const r = Regua.resolverSumido({ ciclo, resposta, alvos: new Set(['10']), em: L2 });
  return { ...r, evento: r.eventos.at(-1) || null };
};

test('sumido e concluído no Pipefy: vale a data de conclusão de lá', () => {
  const [c] = lido(card('1'));
  const r = resolver(c, { card: { id: '1', done: true, finished_at: '2026-12-10T13:00:00Z', expired: false, due_date: null, current_phase: { name: 'Concluído' }, pipe: { id: '10' } }, erro: null });
  assert.equal(r.ciclo.situacao, 'CONCLUIDO');
  assert.equal(r.ciclo.concluido_em, '2026-12-10T13:00:00.000Z');
  assert.equal(r.ciclo.concluido_no_prazo, true);
  assert.equal(r.evento.tipo, 'CONCLUIU');
  assert.equal(r.evento.em, '2026-12-10T13:00:00.000Z');
  assert.equal(r.evento.de, 'Triagem');
  assert.equal(r.evento.para, 'Concluído');
});

test('concluído depois de expirar não conta no prazo', () => {
  const pronto = (extra) => ({ card: { id: '1', done: true, finished_at: '2026-12-10T13:00:00Z', pipe: { id: '10' }, ...extra }, erro: null });
  const [aberto] = lido(card('1'));
  const [expirado] = lido(card('1', { expired: true }));
  assert.equal(resolver(aberto, pronto({ due_date: '2026-12-10T12:00:00Z' })).ciclo.concluido_no_prazo, false);
  assert.equal(resolver(aberto, pronto({ expired: true })).ciclo.concluido_no_prazo, false);
  assert.equal(resolver(expirado, pronto({})).ciclo.concluido_no_prazo, false);
});

test('não encontrado no Pipefy é excluído; outro erro fica só como saiu', () => {
  const [c] = lido(card('1'));
  const excluido = resolver(c, { card: null, erro: "Couldn't find Card with 'id'=1" });
  assert.equal(excluido.ciclo.situacao, 'EXCLUIDO');
  assert.equal(excluido.evento.tipo, 'SAIU');
  assert.equal(excluido.evento.para, 'EXCLUIDO');
  const saiu = resolver(c, { card: null, erro: 'Permission denied' });
  assert.equal(saiu.ciclo.situacao, 'SAIU');
  assert.equal(saiu.evento.para, 'SAIU');
  assert.equal(saiu.ciclo.concluido_em, null);
});

test('sumido que continua aberto: no painel segue aberto, em pipe de fora sai da conta', () => {
  const [c] = lido(card('1'));
  const aqui = resolver({ ...c, sumiu_em: L2.toISOString() }, { card: { id: '1', done: false, pipe: { id: '10' } }, erro: null });
  assert.equal(aqui.ciclo.situacao, 'ABERTO');
  assert.equal(aqui.ciclo.sumiu_em, null);
  assert.equal(aqui.evento, null);
  const fora = resolver(c, { card: { id: '1', done: false, pipe: { id: '77' } }, erro: null });
  assert.equal(fora.ciclo.situacao, 'FORA');
  assert.equal(fora.evento.tipo, 'SAIU');
  assert.equal(fora.evento.para, 'FORA');
});

test('expirou e foi concluído entre duas leituras: o atraso também conta, na data do vencimento', () => {
  const [c] = lido(card('1', { due_date: '2026-12-10T10:00:00Z' }));
  const r = resolver(c, { card: { id: '1', done: true, finished_at: '2026-12-10T11:30:00Z', due_date: '2026-12-10T10:00:00Z', pipe: { id: '10' } }, erro: null });
  assert.deepEqual(tipos(r), ['EXPIROU', 'CONCLUIU']);
  assert.equal(r.eventos[0].em, '2026-12-10T10:00:00.000Z');
  assert.equal(r.ciclo.expirou_em, '2026-12-10T10:00:00.000Z');
  assert.deepEqual(r.ciclo.expirou_resp, ['João']);
  const [jaExpirado] = lido(card('1', { expired: true }));
  assert.deepEqual(tipos(resolver(jaExpirado, { card: { id: '1', done: true, finished_at: '2026-12-10T11:30:00Z', expired: true, pipe: { id: '10' } }, erro: null })), ['CONCLUIU']);
});

test('trocou de mão antes de concluir: a conclusão é de quem ficou com o card', () => {
  const [c] = lido(card('1'));
  const pronto = (nomes) => ({ card: { id: '1', done: true, finished_at: '2026-12-10T11:00:00Z', pipe: { id: '10' }, assignees: nomes.map(name => ({ name })) }, erro: null });
  const r = resolver(c, pronto(['Maria']));
  assert.deepEqual(tipos(r), ['MUDOU_RESP', 'CONCLUIU']);
  assert.deepEqual([r.eventos[0].de, r.eventos[0].para], [['João'], ['Maria']]);
  assert.deepEqual(r.evento.responsaveis, ['Maria']);
  assert.deepEqual(r.ciclo.responsaveis, ['Maria']);
  const vazio = resolver(c, pronto([]));
  assert.deepEqual(tipos(vazio), ['CONCLUIU']);
  assert.deepEqual(vazio.ciclo.responsaveis, ['João'], 'resposta sem responsável não apaga quem era');
});

test('prorrogar o vencimento de um card atrasado não cria atraso novo para quem prorrogou', () => {
  const comJoao = lido(card('1', { late: true, expired: true }));
  const r = comparar([card('1', { late: true, assignees: [{ name: 'Maria' }] })], comJoao, L2);
  assert.deepEqual(tipos(r), ['MUDOU_RESP']);
  assert.equal(r.ciclos[0].atrasado, true);
});

test('renomear a fase no Pipefy não conta como card que andou nem como atraso novo', () => {
  const antes = lido(card('1', { late: true, faseId: '500' }));
  const r = comparar([card('1', { late: true, faseId: '500', fase: 'Triagem inicial' })], antes, L2);
  assert.deepEqual(tipos(r), []);
  assert.equal(r.ciclos[0].fase, 'Triagem inicial');
  assert.deepEqual(tipos(comparar([card('1', { faseId: '501' })], antes, L2)), ['MUDOU_FASE'], 'fase homônima é outra fase');
});

// ---------- foto do dia ----------
test('foto: card de duas pessoas do mesmo setor conta uma vez no setor e uma em cada pessoa', () => {
  const ciclos = [
    ...lido(card('1', { late: true, assignees: [{ name: 'João' }, { name: 'Maria' }] })),
    ...lido(card('2', { expired: true, assignees: [] })),
    ...lido(card('3', { assignees: [{ name: 'Visitante' }] }))
  ];
  const foto = Regua.montarFoto({
    ciclos, setorPorUsuario: new Map([['João', 'EXPEDIÇÃO'], ['Maria', 'EXPEDIÇÃO']]), nomePipe: new Map([['10', 'Trocas']])
  });
  const linha = (tipo, chave) => foto.find(l => l.tipo === tipo && l.chave === chave);
  const nums = (l) => [l.abertos, l.no_prazo, l.atrasados, l.expirados];
  assert.deepEqual(nums(linha('total', '*')), [3, 1, 1, 1]);
  assert.deepEqual(nums(linha('pipe', '10')), [3, 1, 1, 1]);
  assert.equal(linha('pipe', '10').nome, 'Trocas');
  assert.deepEqual(nums(linha('setor', 'EXPEDIÇÃO')), [1, 0, 1, 0]);
  assert.deepEqual(nums(linha('setor', '(SEM SETOR)')), [2, 1, 0, 1]);
  assert.deepEqual(nums(linha('pessoa', 'João')), [1, 0, 1, 0]);
  assert.deepEqual(nums(linha('pessoa', 'Maria')), [1, 0, 1, 0]);
  assert.deepEqual(nums(linha('pessoa', '(SEM RESPONSÁVEL)')), [1, 0, 0, 1]);
});

test('foto sem nenhum card ainda grava o total zerado', () => {
  const foto = Regua.montarFoto({ ciclos: [], setorPorUsuario: new Map(), nomePipe: new Map() });
  assert.deepEqual(foto.map(l => [l.tipo, l.abertos]), [['total', 0]]);
});
