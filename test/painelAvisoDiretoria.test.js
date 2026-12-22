// Painel da diretoria dos avisos aos gestores (services/painelAvisoDiretoria.js).
// Primeira parte: regras puras. Segunda: banco de verdade (só com PG_TESTE_DATABASE).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const D = require('../services/painelAvisoDiretoria');

const FERIADOS = ['2027-01-01'];
const agora = (iso) => ({ agora: new Date(iso), feriados: FERIADOS });
const aviso = (o = {}) => ({
  id: 1, ciclo: '2027-01-11', tipo: 'SEMANAL', gestor_id: 'g1', gestor_nome: 'ANA LIMA', setores: ['EXP'], status: 'ENVIADO',
  enviado_em: '2027-01-11T11:05:00Z', aberto_em: null, aberturas: 0, ciencia_em: null, ciencia_tipo: null, lembrete_status: null, ...o
});

// ---------- estado de um aviso ----------
test('estado: não saiu, na fila e ciente', () => {
  const qua = agora('2027-01-12T12:00:00Z');
  assert.equal(D.estadoDoAviso(aviso({ status: 'ERRO' }), qua), 'NAO_SAIU');
  assert.equal(D.estadoDoAviso(aviso({ status: 'SEM_WHATSAPP' }), qua), 'NAO_SAIU');
  assert.equal(D.estadoDoAviso(aviso({ status: 'PENDENTE' }), qua), 'NA_FILA');
  assert.equal(D.estadoDoAviso(aviso({ status: 'ENVIANDO' }), qua), 'NA_FILA');
  assert.equal(D.estadoDoAviso(aviso({ ciencia_em: '2027-01-11T15:00:00Z' }), qua), 'CIENTE');
});

test('estado: sem ciência fica "aguardando" até o lembrete e "pendente" depois dele', () => {
  assert.equal(D.estadoDoAviso(aviso(), agora('2027-01-12T12:00:00Z')), 'AGUARDANDO');
  assert.equal(D.estadoDoAviso(aviso(), agora('2027-01-13T10:00:00Z')), 'AGUARDANDO');            // dia do lembrete, antes dele
  assert.equal(D.estadoDoAviso(aviso({ lembrete_status: 'ENVIADO' }), agora('2027-01-13T12:00:00Z')), 'PENDENTE');
  assert.equal(D.estadoDoAviso(aviso(), agora('2027-01-14T12:00:00Z')), 'PENDENTE');              // passou o dia do lembrete
  assert.equal(D.estadoDoAviso(aviso({ ciclo: new Date(2027, 0, 11) }), agora('2027-01-14T12:00:00Z')), 'PENDENTE');   // DATE do banco
});

test('estado: aviso reenviado tarde fica "aguardando" por 48 h, mesmo passado o dia do lembrete', () => {
  const tarde = aviso({ enviado_em: '2027-01-14T13:00:00Z' });                                    // reenviado na quinta
  assert.equal(D.estadoDoAviso(tarde, agora('2027-01-14T13:30:00Z')), 'AGUARDANDO');
  assert.equal(D.estadoDoAviso(tarde, agora('2027-01-16T12:00:00Z')), 'AGUARDANDO');
  assert.equal(D.estadoDoAviso(tarde, agora('2027-01-16T13:30:00Z')), 'PENDENTE');
  assert.equal(D.estadoDoAviso({ ...tarde, lembrete_status: 'ENVIADO' }, agora('2027-01-14T13:30:00Z')), 'PENDENTE');
});

test('estado: erro do nosso lado mas o gestor abriu e deu ciência conta como recebido', () => {
  const ctx = agora('2027-01-14T12:00:00Z');
  assert.equal(D.estadoDoAviso(aviso({ status: 'ERRO', enviado_em: null, aberto_em: '2027-01-11T12:00:00Z', ciencia_em: '2027-01-11T12:30:00Z' }), ctx), 'CIENTE');
  assert.equal(D.estadoDoAviso(aviso({ status: 'ERRO', enviado_em: null, aberto_em: '2027-01-11T12:00:00Z' }), ctx), 'PENDENTE');
  const [l] = D.linhasDosGestores({ avisos: [aviso({ status: 'ERRO', enviado_em: null, aberto_em: '2027-01-11T12:00:00Z', ciencia_em: '2027-01-11T12:30:00Z' })],
    promessas: [], semanas: ['2027-01-11'], historico: new Map(), ...ctx });
  assert.deepEqual([l.enviados, l.abriram, l.ciencias, l.ultimoEstado], [1, 1, 1, 'CIENTE']);
});

// ---------- o que o gestor assumiu ----------
test('contas do aviso: cancelada fica fora e as colunas somam os assumidos', () => {
  const p = (status) => ({ status });
  const c = D.contasDoAviso(['ANDOU', 'ANDOU', 'ANDOU_ATRASO', 'VENCEU', 'ABERTA', 'REPASSADA', 'ATENDIDA', 'CANCELADA'].map(p));
  assert.deepEqual(c, { assumidos: 7, andaramNoPrazo: 2, andaramComAtraso: 1, venceram: 1, aindaNoPrazo: 1, repassados: 2 });
  assert.deepEqual(D.contasDoAviso([]), { assumidos: 0, andaramNoPrazo: 0, andaramComAtraso: 0, venceram: 0, aindaNoPrazo: 0, repassados: 0 });
});

// ---------- uma linha por gestor ----------
const AVISOS = [
  aviso({ id: 1, ciclo: '2027-01-04', tipo: 'FECHAMENTO', enviado_em: '2027-01-04T11:05:00Z', aberto_em: '2027-01-04T12:00:00Z', aberturas: 2,
    ciencia_em: '2027-01-04T15:05:00Z', ciencia_tipo: 'COMPLETA' }),
  aviso({ id: 2, setores: ['EXP', 'FIN'] }),
  aviso({ id: 3, ciclo: '2027-01-04', tipo: 'FECHAMENTO', gestor_id: 'g2', gestor_nome: 'BIA REIS', setores: ['FIN'], enviado_em: '2027-01-04T11:05:00Z',
    aberto_em: '2027-01-04T20:00:00Z', aberturas: 1, ciencia_em: '2027-01-05T11:05:00Z', ciencia_tipo: 'COMPLETA' }),
  aviso({ id: 4, gestor_id: 'g2', gestor_nome: 'BIA REIS', setores: ['FIN'], aberto_em: '2027-01-11T12:00:00Z', aberturas: 1,
    ciencia_em: '2027-01-11T13:05:00Z', ciencia_tipo: 'COMPLETA' }),
  aviso({ id: 5, gestor_id: 'g3', gestor_nome: 'CAIO DIAS', setores: ['FIN'] })
];
const PROMESSAS = [
  { aviso_id: 1, status: 'ANDOU' }, { aviso_id: 1, status: 'ANDOU_ATRASO' }, { aviso_id: 1, status: 'VENCEU' }, { aviso_id: 1, status: 'CANCELADA' },
  { aviso_id: 3, status: 'ANDOU' }, { aviso_id: 3, status: 'REPASSADA' },
  { aviso_id: 4, status: 'ABERTA' }
];
const linhas = (extra = {}) => D.linhasDosGestores({
  avisos: AVISOS, promessas: PROMESSAS, semanas: ['2026-12-28', '2027-01-04', '2027-01-11'],
  historico: new Map([['g1', { enviadosHa48h: 2, abertos: 1 }], ['g2', { enviadosHa48h: 2, abertos: 2 }], ['g3', { enviadosHa48h: 1, abertos: 0 }]]),
  ...agora('2027-01-14T12:00:00Z'), ...extra
});

test('linha do gestor: pendentes primeiro, depois o nome; quem deu ciência por último', () => {
  assert.deepEqual(linhas().map(l => [l.gestorId, l.ultimoEstado]), [['g1', 'PENDENTE'], ['g3', 'PENDENTE'], ['g2', 'CIENTE']]);
});

test('linha do gestor: nome e setores do aviso mais novo, envio, abertura, ciência e tempo até ela', () => {
  const [ana, , bia] = linhas();
  assert.equal(ana.nome, 'ANA LIMA');
  assert.deepEqual(ana.setores, ['EXP', 'FIN']);
  assert.deepEqual([ana.enviados, ana.abriram, ana.ciencias, ana.pendentes, ana.horasAteCiencia], [2, 1, 1, 1, 4]);
  assert.deepEqual([bia.enviados, bia.abriram, bia.ciencias, bia.pendentes, bia.horasAteCiencia], [2, 2, 2, 0, 13]);   // média de 24 h e 2 h
  assert.deepEqual(ana.avisos.map(a => [a.id, a.estado]), [[2, 'PENDENTE'], [1, 'CIENTE']]);                         // mais novo primeiro
  assert.equal(ana.avisos[1].horasAteCiencia, 4);
  assert.equal(ana.avisos[0].horasAteCiencia, null);
});

test('linha do gestor: cards assumidos, andaram, venceram e repassados', () => {
  const [ana, , bia] = linhas();
  assert.deepEqual([ana.assumidos, ana.andaramNoPrazo, ana.andaramComAtraso, ana.venceram, ana.aindaNoPrazo, ana.repassados], [3, 1, 1, 1, 0, 0]);
  assert.deepEqual([bia.assumidos, bia.andaramNoPrazo, bia.andaramComAtraso, bia.venceram, bia.aindaNoPrazo, bia.repassados], [3, 1, 0, 0, 1, 1]);
});

test('linha do gestor confere com os avisos dele, um a um', () => {
  const campos = ['enviados', 'abriram', 'ciencias', 'pendentes', 'assumidos', 'andaramNoPrazo', 'andaramComAtraso', 'venceram', 'aindaNoPrazo', 'repassados'];
  for (const l of linhas()) {
    const soma = (k) => l.avisos.reduce((s, a) => s + (k === 'enviados' ? Number(a.enviado)
      : k === 'abriram' ? Number(!!a.abertoEm) : k === 'ciencias' ? Number(!!a.cienciaEm) : k === 'pendentes' ? Number(a.estado === 'PENDENTE') : a[k]), 0);
    for (const k of campos) assert.equal(l[k], soma(k), `${l.gestorId}.${k}`);
  }
});

test('evolução: uma marca por semana, vazia quando não houve aviso', () => {
  const [ana] = linhas();
  assert.deepEqual(ana.semanas, [{ ciclo: '2026-12-28', estado: null }, { ciclo: '2027-01-04', estado: 'CIENTE' }, { ciclo: '2027-01-11', estado: 'PENDENTE' }]);
  // as semanas podem vir de avisos fora do período escolhido
  const [so] = D.linhasDosGestores({ avisos: [AVISOS[1]], avisosSemanas: AVISOS, promessas: [], semanas: ['2027-01-04', '2027-01-11'],
    historico: new Map(), ...agora('2027-01-14T12:00:00Z') });
  assert.deepEqual(so.semanas.map(s => s.estado), ['CIENTE', 'PENDENTE']);
  assert.equal(so.avisos.length, 1);
});

test('selo "conferir número": só para quem tem aviso enviado há mais de 48 h e nunca abriu nenhum', () => {
  const l = linhas();
  assert.deepEqual(l.map(x => [x.gestorId, x.conferirNumero]), [['g1', false], ['g3', true], ['g2', false]]);
  const semHistorico = linhas({ historico: new Map([['g3', { enviadosHa48h: 0, abertos: 0 }]]) });
  assert.equal(semHistorico.find(x => x.gestorId === 'g3').conferirNumero, false);
});

test('aviso que não saiu conta como aviso, mas não como enviado', () => {
  const [l] = D.linhasDosGestores({ avisos: [aviso({ status: 'SEM_WHATSAPP', enviado_em: null })], promessas: [], semanas: ['2027-01-11'],
    historico: new Map(), ...agora('2027-01-14T12:00:00Z') });
  assert.deepEqual([l.avisos.length, l.enviados, l.ultimoEstado], [1, 0, 'NAO_SAIU']);
});

// ---------- sem gestor para cobrar ----------
test('sem gestor para cobrar: os três motivos, agrupados por pessoa e por setor', () => {
  const setorPorUsuario = new Map([['João', 'EXP'], ['Pedro', 'FIN'], ['Lia', 'SAC']]);
  const c = (id, o) => ({ card_id: id, pipe_id: '10', titulo: `Card ${id}`, responsaveis: [], situacao: 'ABERTO', sumiu_em: null,
    criado_em: '2027-01-05T12:00:00Z', atrasado: false, expirado: false, ...o });
  const r = D.semGestor({
    ciclos: [
      c('1', { expirado: true }),
      c('2', { responsaveis: ['Zé'], atrasado: true }),
      c('3', { responsaveis: ['Lia'] }),
      c('4', { responsaveis: ['Lia', 'João'] }),                                   // João é de setor com gestor
      c('5', { responsaveis: ['Zé', 'Lia'] }),
      c('6', { responsaveis: ['Zé'], situacao: 'CONCLUIDO' }),
      c('7', { responsaveis: ['Zé'], criado_em: '2026-11-20T12:00:00Z' }),          // antes do início da contagem
      c('8', { responsaveis: ['Zé'], sumiu_em: '2027-01-10T12:00:00Z' })
    ],
    setorPorUsuario, setoresComGestor: ['EXP', 'FIN'], inicio: new Date('2026-12-01T03:00:00Z'), pipes: new Map([['10', 'Trocas']])
  });
  assert.deepEqual(r.contagem, { semResponsavel: 1, responsavelSemSetor: 1, setorSemGestor: 2, repasseSemGestor: 0 });
  assert.deepEqual(r.cards.map(x => [x.cardId, x.motivo, x.situacao]), [
    ['1', 'SEM_RESPONSAVEL', 'EXPIRADO'], ['2', 'RESPONSAVEL_SEM_SETOR', 'ATRASADO'], ['3', 'SETOR_SEM_GESTOR', 'NO_PRAZO'], ['5', 'SETOR_SEM_GESTOR', 'NO_PRAZO']
  ]);
  assert.deepEqual(r.pessoasSemSetor, [{ nome: 'Zé', cards: 2 }]);
  assert.deepEqual(r.setoresSemGestor, [{ setor: 'SAC', cards: 2 }]);
  assert.equal(r.cards[0].pipe, 'Trocas');
  assert.equal(r.cards[0].link, 'https://app.pipefy.com/open-cards/1');
  assert.deepEqual(r.cards[3].setores, ['SAC']);
});

test('sem gestor para cobrar: card repassado a setor que ficou sem gestor vai para o quadro', () => {
  const setorPorUsuario = new Map([['João', 'EXP'], ['Pedro', 'FIN']]);
  const c = (id, resp) => ({ card_id: id, pipe_id: '10', titulo: `Card ${id}`, responsaveis: resp, situacao: 'ABERTO', sumiu_em: null,
    criado_em: '2027-01-05T12:00:00Z', atrasado: true, expirado: false });
  const r = D.semGestor({
    ciclos: [c('1', ['João']), c('2', ['João']), c('3', ['João'])],
    repasses: [
      { card_id: '1', setor_destino: 'FIN', gestor_nome: 'ANA LIMA' },     // FIN perdeu o gestor
      { card_id: '2', setor_destino: 'EXP', gestor_nome: 'BIA REIS' },     // EXP tem gestor: segue o fluxo normal
      { card_id: '9', setor_destino: 'FIN', gestor_nome: 'ANA LIMA' }      // card que não está mais aberto
    ],
    setorPorUsuario, setoresComGestor: ['EXP'], inicio: new Date('2026-12-01T03:00:00Z')
  });
  assert.deepEqual(r.cards.map(x => [x.cardId, x.motivo, x.setores, x.repassadoPor]), [['1', 'REPASSE_SEM_GESTOR', ['FIN'], 'ANA LIMA']]);
  assert.equal(r.contagem.repasseSemGestor, 1);
  assert.deepEqual(r.setoresSemGestor, [{ setor: 'FIN', cards: 1 }]);
});
