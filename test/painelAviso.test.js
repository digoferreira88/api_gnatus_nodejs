// Regras dos avisos aos gestores (services/painelAviso.js): funções puras.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const A = require('../services/painelAviso');

const FERIADOS = ['2027-01-01', '2027-02-08', '2027-02-09', '2027-03-26', '2027-04-21', '2027-05-01'];
const CFG = { avisoDia: 1, feriados: FERIADOS };
const meiaNoite = (dia) => new Date(`${dia}T00:00:00-03:00`);

// ---------- calendário ----------
test('04/01/2027 é o envio da semana e fecha dezembro', () => {
  assert.equal(A.cicloDaSemana('2027-01-06', CFG), '2027-01-04');
  assert.equal(A.cicloDaSemana('2027-01-10', CFG), '2027-01-04');   // domingo é da semana que começou na segunda
  assert.deepEqual(A.ehFechamento('2027-01-04', CFG), { fechamento: true, mesRef: '2026-12-01' });
});

test('a segunda semana do mês não é fechamento', () => {
  assert.deepEqual(A.ehFechamento('2027-01-11', CFG), { fechamento: false, mesRef: null });
});

test('segunda e terça de Carnaval: o envio vai para quarta e o lembrete para sexta', () => {
  assert.equal(A.cicloDaSemana('2027-02-08', CFG), '2027-02-10');
  assert.equal(A.diaDoLembrete('2027-02-10', FERIADOS), '2027-02-12');
});

test('o primeiro envio de fevereiro fecha janeiro', () => {
  assert.deepEqual(A.ehFechamento('2027-02-01', CFG), { fechamento: true, mesRef: '2027-01-01' });
});

test('lembrete que cai em feriado vai para o próximo dia útil', () => {
  assert.equal(A.diaDoLembrete('2027-04-19', FERIADOS), '2027-04-22');   // 21/04 Tiradentes
  assert.equal(A.diaDoLembrete('2027-01-04', FERIADOS), '2027-01-06');
});

test('diaUtil: fim de semana e feriado não são', () => {
  assert.equal(A.diaUtil('2027-01-02', FERIADOS), false);   // sábado
  assert.equal(A.diaUtil('2027-01-01', FERIADOS), false);   // feriado
  assert.equal(A.diaUtil('2027-01-04', FERIADOS), true);
  assert.equal(A.proximoDiaUtil('2027-01-01', FERIADOS), '2027-01-04');
});

// ---------- períodos ----------
test('semanal em 31/03 compara com fevereiro até o último dia dele, não com 03/03', () => {
  const p = A.periodos({ agora: new Date('2027-03-31T11:00:00Z'), fechamento: false, mesRef: null });
  assert.deepEqual(p.atual.de, meiaNoite('2027-03-01'));
  assert.deepEqual(p.atual.ate, new Date('2027-03-31T11:00:00Z'));
  assert.deepEqual(p.anterior.de, meiaNoite('2027-02-01'));
  assert.deepEqual(p.anterior.ate, meiaNoite('2027-03-01'));
  assert.equal(p.atual.rotulo, '01/03 a 31/03');
  assert.equal(p.anterior.rotulo, '01/02 a 28/02');
});

test('semanal no meio do mês compara com os mesmos dias do mês passado', () => {
  const p = A.periodos({ agora: new Date('2027-01-11T11:00:00Z'), fechamento: false, mesRef: null });
  assert.deepEqual(p.anterior.de, meiaNoite('2026-12-01'));
  assert.deepEqual(p.anterior.ate, new Date('2026-12-11T11:00:00Z'));
  assert.equal(p.anterior.rotulo, '01/12 a 11/12');
});

test('fechamento: mês inteiro contra mês inteiro', () => {
  const p = A.periodos({ agora: new Date('2027-01-04T11:00:00Z'), fechamento: true, mesRef: '2026-12-01' });
  assert.deepEqual(p.atual.de, meiaNoite('2026-12-01'));
  assert.deepEqual(p.atual.ate, meiaNoite('2027-01-01'));
  assert.deepEqual(p.anterior.de, meiaNoite('2026-11-01'));
  assert.deepEqual(p.anterior.ate, meiaNoite('2026-12-01'));
  assert.equal(p.atual.rotulo, 'dezembro de 2026');
  assert.equal(p.anterior.rotulo, 'novembro de 2026');
});

// ---------- números, cards, promessas, ciência ----------
const SETOR = new Map([['João', 'EXPEDIÇÃO'], ['Maria', 'EXPEDIÇÃO'], ['Pedro', 'SAC'], ['Ana', 'SAC']]);
const AGORA = new Date('2027-01-11T11:00:00Z');   // segunda 11/01, 08h
const PER = A.periodos({ agora: AGORA, fechamento: false, mesRef: null });
const INICIO = meiaNoite('2026-12-01');
let seq = 0;
const ciclo = (extra = {}) => ({
  card_id: String(++seq), pipe_id: '10', titulo: `Card ${seq}`, fase: 'Triagem', fase_id: 'f1', responsaveis: ['João'],
  vencimento: null, criado_em: '2027-01-05T12:00:00Z', situacao: 'ABERTO', atrasado: false, expirado: false,
  sumiu_em: null, atrasou_em: null, expirou_em: null, concluido_em: null, concluido_no_prazo: null, encerrado_em: null, ...extra
});
const evento = (card, tipo, em, responsaveis, para = null) => ({ card_id: card.card_id, tipo, em, responsaveis, para });
const numeros = (setores, ciclos, eventos = [], fotoAnterior = new Map()) =>
  A.numerosDoSetor({ setores, ciclos, eventos, setorPorUsuario: SETOR, periodos: PER, fotoAnterior, inicio: INICIO });

test('card de responsáveis de dois setores conta nos dois', () => {
  const c = ciclo({ responsaveis: ['João', 'Pedro'], expirado: true });
  assert.equal(numeros(['EXPEDIÇÃO'], [c]).expirados, 1);
  assert.equal(numeros(['SAC'], [c]).expirados, 1);
  assert.equal(numeros(['EXPEDIÇÃO', 'SAC'], [c]).abertos, 1);   // no total do gestor, uma vez
});

test('fila, % no prazo e comparação com a última foto do mês passado', () => {
  const cs = [ciclo(), ciclo({ atrasado: true }), ciclo({ expirado: true, atrasado: true }), ciclo()];
  const n = numeros(['EXPEDIÇÃO'], cs, [], new Map([['EXPEDIÇÃO', { abertos: 10, no_prazo: 6 }]]));
  assert.deepEqual([n.abertos, n.noPrazo, n.atrasados, n.expirados, n.pctNoPrazo, n.pctAnterior], [4, 2, 1, 1, 50, 60]);
});

test('entraram e concluídos no período; sem comparação antes do início da contagem', () => {
  const cs = [
    ciclo({ criado_em: '2027-01-03T12:00:00Z' }),
    ciclo({ criado_em: '2026-12-20T12:00:00Z', situacao: 'CONCLUIDO', concluido_em: '2027-01-06T12:00:00Z', concluido_no_prazo: true }),
    ciclo({ criado_em: '2026-12-05T12:00:00Z', situacao: 'CONCLUIDO', concluido_em: '2026-12-08T12:00:00Z', concluido_no_prazo: false })
  ];
  const n = numeros(['EXPEDIÇÃO'], cs);
  assert.deepEqual([n.entraram, n.concluidos, n.concluidosNoPrazo], [1, 1, 1]);
  assert.deepEqual(n.anterior, { entraram: 1, concluidos: 1, concluidosNoPrazo: 0 });   // 01/12 a 11/12: só o de 05/12
  const dez = A.numerosDoSetor({ setores: ['EXPEDIÇÃO'], ciclos: cs, eventos: [], setorPorUsuario: SETOR,
    periodos: A.periodos({ agora: new Date('2027-01-04T11:00:00Z'), fechamento: true, mesRef: '2026-12-01' }), fotoAnterior: new Map(), inicio: INICIO });
  assert.equal(dez.anterior, null);   // novembro é antes de 01/12
  assert.equal(dez.pctAnterior, null);
});

test('mais atrasa: cada card uma vez por pessoa, "5 de 8", desempate pelo %', () => {
  const j1 = ciclo({ responsaveis: ['João'] }), j2 = ciclo({ responsaveis: ['João'] }), j3 = ciclo({ responsaveis: ['João'] }), j4 = ciclo({ responsaveis: ['João'] });
  const m1 = ciclo({ responsaveis: ['Maria'] }), m2 = ciclo({ responsaveis: ['Maria'] });
  const ev = [
    evento(j1, 'ATRASOU', '2027-01-06T12:00:00Z', ['João']), evento(j1, 'EXPIROU', '2027-01-07T12:00:00Z', ['João']),
    evento(j2, 'ATRASOU', '2027-01-06T12:00:00Z', ['João']),
    evento(m1, 'ATRASOU', '2027-01-06T12:00:00Z', ['Maria']), evento(m2, 'EXPIROU', '2027-01-06T12:00:00Z', ['Maria']),
    evento(j3, 'ATRASOU', '2026-12-28T12:00:00Z', ['João'])   // mês passado: não conta
  ];
  const n = numeros(['EXPEDIÇÃO'], [j1, j2, j3, j4, m1, m2], ev);
  assert.deepEqual(n.maisAtrasa, { nome: 'Maria', qtd: 2, de: 2, pct: 100 });   // João 2 de 4 (50%)
});

test('mais concentra: pessoa da equipe com mais cards abertos, com a fatia da fila', () => {
  const cs = [ciclo({ responsaveis: ['João'] }), ciclo({ responsaveis: ['João', 'Pedro'] }), ciclo({ responsaveis: ['Maria'] }), ciclo({ responsaveis: ['Pedro'] })];
  assert.deepEqual(numeros(['EXPEDIÇÃO'], cs).maisConcentra, { nome: 'João', qtd: 2, pct: 67 });   // Pedro é do SAC
});

const escolher = (ciclos, extra = {}) => A.escolherCards({
  setores: ['EXPEDIÇÃO'], ciclos, setorPorUsuario: SETOR, naFaseDesde: new Map(), promessas: [], repasses: [],
  pipesComErro: new Set(), agora: AGORA, ...extra
});

test('lista: expirados primeiro (mais dias), depois atrasados (mais dias na fase), até 5', () => {
  const e1 = ciclo({ expirado: true, vencimento: '2027-01-08T12:00:00Z' });
  const e2 = ciclo({ expirado: true, vencimento: '2027-01-02T12:00:00Z' });
  const a1 = ciclo({ atrasado: true }), a2 = ciclo({ atrasado: true });
  const extras = [1, 2, 3].map(() => ciclo({ atrasado: true }));
  const ok = ciclo();
  const naFase = new Map([[a1.card_id, new Date('2027-01-09T12:00:00Z')], [a2.card_id, new Date('2026-12-20T12:00:00Z')]]);
  const l = escolher([ok, a1, e1, a2, e2, ...extras], { naFaseDesde: naFase });
  assert.equal(l.length, 5);
  assert.deepEqual(l.slice(0, 4).map(c => c.cardId), [e2.card_id, e1.card_id, a2.card_id, a1.card_id]);
  assert.deepEqual([l[0].situacao, l[0].dias, l[2].situacao, l[2].dias], ['EXPIRADO', 9, 'ATRASADO', 22]);
  assert.ok(!l.some(c => c.cardId === ok.card_id));
});

test('lista: promessa aberta tira o card; repasse vem primeiro com quem repassou; processo com erro fica fora', () => {
  const prometido = ciclo({ expirado: true }), repassado = ciclo({ responsaveis: ['Maria'] }), comErro = ciclo({ expirado: true, pipe_id: '99' }), outro = ciclo({ atrasado: true });
  const l = escolher([prometido, repassado, comErro, outro], {
    promessas: [{ id: 1, card_id: prometido.card_id, status: 'ABERTA', acao: 'COBRAR', prazo: '2027-01-15' }],
    repasses: [{ id: 7, card_id: repassado.card_id, status: 'REPASSADA', setor_destino: 'EXPEDIÇÃO', gestor_nome: 'Carla' }],
    pipesComErro: new Set(['99'])
  });
  assert.deepEqual(l.map(c => c.cardId), [repassado.card_id, outro.card_id]);
  assert.deepEqual([l[0].repasseDe, l[0].repassadoPor], [7, 'Carla']);
});

test('lista: promessa em aberto tira o card só do próprio setor; a outra área do card continua vendo', () => {
  const dois = ciclo({ atrasado: true, responsaveis: ['João', 'Pedro'] });   // EXPEDIÇÃO e SAC
  const promessas = [{ id: 7, card_id: dois.card_id, status: 'ABERTA', acao: 'COBRAR', prazo: '2027-01-15', setor: 'EXPEDIÇÃO' }];
  assert.deepEqual(escolher([dois], { promessas }).map(c => c.cardId), []);
  assert.deepEqual(escolher([dois], { promessas, setores: ['SAC'] }).map(c => c.cardId), [dois.card_id]);
  const venceu = [{ ...promessas[0], status: 'VENCEU' }];   // a promessa vencida é cobrada de quem prometeu
  assert.equal(escolher([dois], { promessas: venceu })[0].prometidoPara, '2027-01-15');
  assert.equal(escolher([dois], { promessas: venceu, setores: ['SAC'] })[0].prometidoPara, null);
});

test('lista: promessa vencida sem andar volta com "prometido para"', () => {
  const venceu = ciclo({ atrasado: true }), outro = ciclo({ expirado: true, vencimento: '2026-12-01T12:00:00Z' });
  const l = escolher([outro, venceu], { promessas: [{ id: 3, card_id: venceu.card_id, status: 'VENCEU', acao: 'COBRAR', prazo: '2027-01-08' }] });
  assert.deepEqual(l.map(c => [c.cardId, c.prometidoPara]), [[venceu.card_id, '2027-01-08'], [outro.card_id, null]]);
});

const prom = (extra = {}) => ({ id: 1, card_id: '500', acao: 'COBRAR', prazo: '2027-01-18', criado_em: '2027-01-11T14:00:00Z', status: 'ABERTA', ...extra });
const ev500 = (tipo, em, para = null) => ({ card_id: '500', tipo, em, responsaveis: ['João'], para });
const avaliar = (p, eventos, agora = new Date('2027-01-13T12:00:00Z'), situacao = 'ABERTO') =>
  A.avaliarPromessa({ promessa: p, eventos, ciclo: { situacao }, agora });

test('andou: mudou de fase depois da promessa; antes dela não conta', () => {
  assert.equal(avaliar(prom(), [ev500('MUDOU_FASE', '2027-01-11T13:00:00Z')]).status, 'ABERTA');
  assert.deepEqual(avaliar(prom(), [ev500('MUDOU_FASE', '2027-01-12T13:00:00Z')]), { status: 'ANDOU', em: '2027-01-12T13:00:00.000Z', motivo: 'MUDOU_FASE' });
});

test('card que andou entre a leitura do aviso e a ciência: promessa sai neutra, não vence contra o gestor', () => {
  const lidoEm = '2027-01-11T09:00:00Z';   // dados do aviso; ciência às 14h; equipe concluiu às 12h
  const antes = [ev500('CONCLUIU', '2027-01-11T12:00:00Z')];
  const tarde = new Date('2027-01-20T12:00:00Z');
  assert.deepEqual(A.avaliarPromessa({ promessa: prom(), eventos: antes, ciclo: { situacao: 'CONCLUIDO' }, agora: tarde, lidoEm }),
    { status: 'CANCELADA', em: tarde.toISOString(), motivo: 'RESOLVIDO_ANTES_DA_CIENCIA' });
  assert.equal(A.avaliarPromessa({ promessa: prom({ status: 'VENCEU' }), eventos: [ev500('MUDOU_FASE', '2027-01-11T12:00:00Z')], ciclo: { situacao: 'ABERTO' }, agora: tarde, lidoEm }).status, 'CANCELADA');
  // antes da leitura do aviso não conta (o aviso já mostrava o card naquele estado)
  assert.equal(A.avaliarPromessa({ promessa: prom(), eventos: [ev500('MUDOU_FASE', '2027-01-11T08:00:00Z')], ciclo: { situacao: 'ABERTO' }, agora: tarde, lidoEm }).status, 'VENCEU');
});

test('trocar o responsável só vale para "redistribuir"; excluir só para "encerrar"', () => {
  const resp = [ev500('MUDOU_RESP', '2027-01-12T13:00:00Z')];
  assert.equal(avaliar(prom(), resp).status, 'ABERTA');
  assert.equal(avaliar(prom({ acao: 'REDISTRIBUIR' }), resp).status, 'ANDOU');
  const excl = [ev500('SAIU', '2027-01-12T13:00:00Z', 'EXCLUIDO')];
  assert.equal(avaliar(prom({ acao: 'ENCERRAR' }), excl, undefined, 'EXCLUIDO').status, 'ANDOU');
  assert.equal(avaliar(prom(), excl, undefined, 'EXCLUIDO').status, 'CANCELADA');
});

test('depois do prazo: andou com atraso; sem andar: venceu', () => {
  const tarde = new Date('2027-01-20T12:00:00Z');
  assert.equal(avaliar(prom(), [ev500('CONCLUIU', '2027-01-18T23:30:00-03:00')], tarde).status, 'ANDOU');   // o dia do prazo vale inteiro
  assert.equal(avaliar(prom(), [ev500('CONCLUIU', '2027-01-19T10:00:00Z')], tarde).status, 'ANDOU_ATRASO');
  assert.deepEqual(avaliar(prom(), [], tarde), { status: 'VENCEU', em: new Date('2027-01-19T00:00:00-03:00').toISOString(), motivo: null });
  assert.equal(avaliar(prom({ status: 'VENCEU' }), [ev500('MUDOU_FASE', '2027-01-20T10:00:00Z')], tarde).status, 'ANDOU_ATRASO');
});

const cardsPagina = [
  { cardId: '1', titulo: 'Troca 1', setor: 'EXPEDIÇÃO', estado: 'PENDENTE' },
  { cardId: '2', titulo: 'Troca 2', setor: 'EXPEDIÇÃO', estado: 'PENDENTE' },
  { cardId: '3', titulo: 'Troca 3', setor: 'EXPEDIÇÃO', estado: 'RESOLVIDO' },
  { cardId: '4', titulo: 'Troca 4', setor: 'EXPEDIÇÃO', estado: 'ASSUMIDO' }
];
const validar = (respostas, cards = cardsPagina) => A.validarCiencia({
  cards, respostas, hoje: '2027-01-11', setoresValidos: ['EXPEDIÇÃO', 'SAC', 'FISCAL'], setoresProprios: ['EXPEDIÇÃO']
});

test('ciência recusada sem ação em todo card pendente; resolvido e assumido não pedem', () => {
  const r = validar([{ cardId: '1', acao: 'COBRAR', prazo: '2027-01-18' }]);
  assert.equal(r.ok, false);
  assert.match(r.erro, /Troca 2/);
  const ok = validar([{ cardId: '1', acao: 'COBRAR', prazo: '2027-01-18', obs: '  falar com a transportadora ' }, { cardId: '2', acao: 'REPASSAR', setorDestino: 'FISCAL' }]);
  assert.equal(ok.ok, true);
  assert.equal(ok.tipo, 'COMPLETA');
  assert.deepEqual(ok.promessas, [
    { cardId: '1', acao: 'COBRAR', prazo: '2027-01-18', setorDestino: null, obs: 'falar com a transportadora' },
    { cardId: '2', acao: 'REPASSAR', prazo: null, setorDestino: 'FISCAL', obs: null }
  ]);
});

test('prazo fora de hoje..+30, repasse sem setor ou para o próprio setor: recusados', () => {
  const um = (r) => validar([r], [cardsPagina[0]]);
  assert.equal(um({ cardId: '1', acao: 'COBRAR', prazo: '2027-02-11' }).ok, false);   // 31 dias
  assert.equal(um({ cardId: '1', acao: 'COBRAR', prazo: '2027-02-10' }).ok, true);    // 30 dias
  assert.equal(um({ cardId: '1', acao: 'ENCERRAR', prazo: '2027-01-10' }).ok, false);  // ontem
  assert.equal(um({ cardId: '1', acao: 'REPASSAR' }).ok, false);
  assert.equal(um({ cardId: '1', acao: 'REPASSAR', setorDestino: 'EXPEDIÇÃO' }).ok, false);
  assert.equal(um({ cardId: '1', acao: 'FAZER NADA', prazo: '2027-01-12' }).ok, false);
});

test('sem card pendente basta o botão: SEM_CARDS ou SEM_CARDS_PROPRIOS', () => {
  assert.deepEqual(validar([], []), { ok: true, tipo: 'SEM_CARDS', promessas: [] });
  assert.deepEqual(validar([], [cardsPagina[2]]), { ok: true, tipo: 'SEM_CARDS', promessas: [] });
  assert.deepEqual(validar([], [cardsPagina[3]]), { ok: true, tipo: 'SEM_CARDS_PROPRIOS', promessas: [] });
});

test('parâmetros dos 3 templates na ordem aprovada', () => {
  const base = { nome: 'ANA PAULA SOUZA', setores: ['EXPEDIÇÃO', 'SAC', 'FISCAL'], link: 'https://x/aviso/t',
    numeros: { abertos: 42, atrasados: 9, expirados: 4, concluidos: 26 }, mesNome: 'dezembro', dataAviso: '04/01' };
  assert.deepEqual(A.parametros('semanal', base), ['Ana', 'EXPEDIÇÃO, SAC e FISCAL', '42', '9', '4', 'https://x/aviso/t']);
  assert.deepEqual(A.parametros('fechamento', { ...base, setores: ['EXPEDIÇÃO', 'SAC'] }), ['Ana', 'dezembro', 'EXPEDIÇÃO e SAC', '26', '9', '4', 'https://x/aviso/t']);
  assert.deepEqual(A.parametros('lembrete', { ...base, setores: ['SAC'] }), ['Ana', '04/01', 'SAC', 'https://x/aviso/t']);
});

test('resumo do que o gestor assumiu no aviso anterior', () => {
  const st = ['ANDOU', 'ANDOU', 'ANDOU_ATRASO', 'ABERTA', 'VENCEU', 'REPASSADA', 'CANCELADA'].map(status => ({ status, acao: status === 'REPASSADA' ? 'REPASSAR' : 'COBRAR' }));
  assert.deepEqual(A.resumoAssumido(st), { total: 6, andaram: 3, comAtraso: 1, noPrazo: 1, venceram: 1, repassados: 1 });
});
