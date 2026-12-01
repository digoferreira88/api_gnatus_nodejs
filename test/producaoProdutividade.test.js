// Testes do motor de produtividade da produção (services/producaoProdutividade.js).
// Rodar:  npm test
//
// Os casos reais vêm da planilha do gerente (docs/Produção/MONITORAMENTO_JIGA_03_V6.xlsx,
// aba MONITORAMENTO): os valores esperados são os que o Excel calculou.

const test = require('node:test');
const assert = require('node:assert/strict');
const P = require('../services/producaoProdutividade');

const H = 3600;
const param = { tolerancia: 0.10, alertaPct: 0.85, limiteDias: 15 };
// Kit Prime 006188: 17:30 para 50 un → 1260 s/un
const KIT_UNIT = (17.5 * H) / 50;

test('OP 8572 (linha 4): 53h20 real × 17h30 padrão → 32,8% e MAIS LENTO', () => {
  const c = P.calcularApontamento({
    inicio_em: '2026-03-10T08:30:00-03:00', fim_em: '2026-03-12T13:50:00-03:00',
    qt_op: 50, qt_produzida: 50, tempo_unit_seg: KIT_UNIT, colaborador_id: 1
  }, param);
  assert.equal(c.status, P.STATUS.ENCERRADO);
  assert.equal(c.treal_seg, 53 * H + 20 * 60);
  assert.equal(c.tpad_seg, 17.5 * H);
  assert.equal(c.diferenca_seg, 35 * H + 50 * 60); // "+35:50"
  assert.ok(Math.abs(c.eficiencia - 0.328125) < 1e-9);
  assert.equal(c.resultado, P.RESULTADO.LENTO);
  assert.equal(c.valido, true);
  assert.deepEqual(c.alertas, []);
});

test('OP 8645 (linha 6): 3h real × 4h51m40 padrão → 162% MAIS RÁPIDO', () => {
  const c = P.calcularApontamento({
    inicio_em: '2026-03-13T11:30:00-03:00', fim_em: '2026-03-13T14:30:00-03:00',
    qt_op: 50, tempo_unit_seg: (4 * H + 51 * 60 + 40) / 50, colaborador_id: 1
  }, param);
  assert.ok(Math.abs(c.eficiencia - 1.62037037) < 1e-6);
  assert.equal(c.resultado, P.RESULTADO.RAPIDO);
});

test('quantidade produzida diferente da OP muda o tempo padrão proporcionalmente', () => {
  const c = P.calcularApontamento({
    inicio_em: '2026-03-10T08:00:00Z', fim_em: '2026-03-10T16:45:00Z',
    qt_op: 50, qt_produzida: 25, tempo_unit_seg: KIT_UNIT, colaborador_id: 1
  }, param);
  assert.equal(c.qtd, 25);
  assert.equal(c.tpad_seg, 8.75 * H);
  assert.equal(c.eficiencia, 1);
  assert.equal(c.resultado, P.RESULTADO.DENTRO);
});

test('faixa de tolerância: ±10% é DENTRO DO PADRÃO, fora disso classifica', () => {
  assert.equal(P.classificar(1.10, 0.1), P.RESULTADO.DENTRO);
  assert.equal(P.classificar(0.90, 0.1), P.RESULTADO.DENTRO);
  assert.equal(P.classificar(1.1001, 0.1), P.RESULTADO.RAPIDO);
  assert.equal(P.classificar(0.8999, 0.1), P.RESULTADO.LENTO);
  assert.equal(P.classificar(null, 0.1), null);
});

test('produto sem tempo padrão: encerra, mas fica fora da eficiência', () => {
  const c = P.calcularApontamento({
    inicio_em: '2026-03-10T08:00:00Z', fim_em: '2026-03-10T10:00:00Z', qt_op: 10, colaborador_id: 1
  }, param);
  assert.equal(c.resultado, P.RESULTADO.SEM_PADRAO);
  assert.equal(c.eficiencia, null);
  assert.equal(c.valido, false);
  assert.ok(c.alertas.includes('PRODUTO SEM TEMPO PADRÃO'));
});

test('tempo real acima de 15 dias: alerta e fora dos indicadores', () => {
  const c = P.calcularApontamento({
    inicio_em: '2025-03-10T08:00:00Z', fim_em: '2026-03-10T08:00:00Z',
    qt_op: 50, tempo_unit_seg: KIT_UNIT, colaborador_id: 1
  }, param);
  assert.equal(c.valido, false);
  assert.ok(c.alertas.some((a) => a.startsWith('TEMPO REAL SUSPEITO')));
});

test('encerrou menos de 1 minuto depois de iniciar (toque errado): alerta e fora da eficiência', () => {
  const c = P.calcularApontamento({
    inicio_em: '2026-03-10T08:00:00Z', fim_em: '2026-03-10T08:00:30Z',
    qt_op: 50, tempo_unit_seg: KIT_UNIT, colaborador_id: 1
  }, param);
  assert.equal(c.valido, false);
  assert.ok(c.alertas.some((a) => a.startsWith('TEMPO REAL MENOR QUE 1 MINUTO')));
  const um = P.calcularApontamento({
    inicio_em: '2026-03-10T08:00:00Z', fim_em: '2026-03-10T08:01:00Z', qt_op: 1, tempo_unit_seg: 60, colaborador_id: 1
  }, param);
  assert.equal(um.valido, true);
  assert.equal(um.eficiencia, 1);
});

test('fim antes do início e encerrado sem colaborador geram alerta', () => {
  const c = P.calcularApontamento({
    inicio_em: '2026-03-10T10:00:00Z', fim_em: '2026-03-10T08:00:00Z', qt_op: 50, tempo_unit_seg: KIT_UNIT
  }, param);
  assert.ok(c.alertas.includes('FIM ANTERIOR AO INÍCIO'));
  assert.ok(c.alertas.includes('ENCERRADO SEM COLABORADOR'));
  assert.equal(c.valido, false);
});

test('OP em andamento: situação pelo % do padrão já consumido', () => {
  const base = { inicio_em: '2026-03-10T08:00:00Z', qt_op: 50, tempo_unit_seg: KIT_UNIT, colaborador_id: 1 };
  const em = (h) => P.calcularApontamento(base, param, new Date(Date.parse(base.inicio_em) + h * H * 1000));
  assert.equal(em(10).situacao, P.SITUACAO.NO_PRAZO);        // 57%
  assert.equal(em(15).situacao, P.SITUACAO.ATENCAO);         // 86% ≥ 85%
  assert.equal(em(19.25).situacao, P.SITUACAO.ATENCAO);      // 110% = no limite
  assert.equal(em(19.5).situacao, P.SITUACAO.ESTOUROU);      // 111%
  assert.equal(em(10).status, P.STATUS.ANDAMENTO);
  assert.equal(em(10).decorrido_seg, 10 * H);
  const sem = P.calcularApontamento({ ...base, tempo_unit_seg: null }, param, new Date('2026-03-10T09:00:00Z'));
  assert.equal(sem.situacao, P.SITUACAO.SEM_PADRAO);
});

test('mediana: ímpar, par, vazia e ignora não numéricos', () => {
  assert.equal(P.mediana([3, 1, 2]), 2);
  assert.equal(P.mediana([4, 1, 3, 2]), 2.5);
  assert.equal(P.mediana([]), null);
  assert.equal(P.mediana([null, 5, NaN]), 5);
});

test('painel: ranking pela mediana (não pelo volume) e KPIs', () => {
  const mk = (id, colab, horasReais, horasPadrao, extra = {}) => {
    const a = {
      id, colaborador_id: colab, produto_codigo: '006188', produto_descricao: 'KIT',
      inicio_em: '2026-03-10T08:00:00Z',
      fim_em: new Date(Date.parse('2026-03-10T08:00:00Z') + horasReais * H * 1000).toISOString(),
      qt_op: 10, tempo_unit_seg: horasPadrao == null ? null : (horasPadrao * H) / 10, ...extra
    };
    return { ...a, calc: P.calcularApontamento(a, param) };
  };
  const linhas = [
    // Ana: muitas OPs, eficiência típica 1,0
    mk(1, 1, 2, 2), mk(2, 1, 2, 2), mk(3, 1, 4, 4), mk(4, 1, 1, 0.5),
    // Bia: poucas OPs, mais rápida (2,0)
    mk(5, 2, 1, 2),
    // OP sem padrão conta em OPs/qtd mas não na eficiência
    mk(6, 2, 3, null),
    // em andamento
    { id: 7, colaborador_id: 1, produto_codigo: '006188', inicio_em: '2026-03-10T08:00:00Z', qt_op: 10, calc: { status: P.STATUS.ANDAMENTO } }
  ];
  const p = P.montarPainel(linhas, [{ id: 1, nome: 'ANA' }, { id: 2, nome: 'BIA' }], param);
  assert.equal(p.kpis.total_ops, 7);
  assert.equal(p.kpis.encerradas, 6);
  assert.equal(p.kpis.em_andamento, 1);
  assert.equal(p.kpis.com_padrao, 5);
  assert.equal(p.kpis.eficiencia_tipica, 1);       // mediana de [1,1,1,0.5,2]
  assert.equal(p.kpis.no_padrao, 4);               // 0,5 é MAIS LENTO
  assert.equal(p.kpis.qtd_produzida, 60);
  assert.deepEqual(p.ranking.map((r) => r.nome), ['BIA', 'ANA']);
  assert.equal(p.ranking[0].eficiencia, 2);
  assert.equal(p.ranking[0].ops, 2);
  assert.equal(p.ranking[0].ops_com_padrao, 1);
  assert.equal(p.ranking[1].eficiencia, 1);
  assert.equal(p.ranking[1].pct_no_padrao, 0.75);
  assert.equal(p.produtos[0].ops, 6);
  assert.equal(p.andamento.length, 1);
});

test('códigos do Protheus: produto e OP com 6 dígitos', () => {
  assert.equal(P.codProduto('6188'), '006188');
  assert.equal(P.codProduto(6188), '006188');
  assert.equal(P.codProduto('010010'), '010010');
  assert.equal(P.codProduto('ABC1'), 'ABC1');
  assert.equal(P.numOp('8645'), '008645');
  assert.equal(P.numOp(' 008645 '), '008645');
});

test('mês de referência no fuso de Brasília', () => {
  assert.equal(P.mesDe(new Date('2026-04-01T01:00:00Z')), '2026-03'); // 22h do dia 31/03 em BRT
  assert.equal(P.mesDe(new Date('2026-04-01T04:00:00Z')), '2026-04');
});

// ── Serviços sem OP (embalagem etc.) — spec 2026-12-01-producao-servicos-sem-op-design.md ──

const EMB = 180; // Embalagem: 3 min por caixa
const SERV = (extra) => ({ tipo: 'servico', inicio_em: '2026-12-01T08:00:00Z', fim_em: '2026-12-01T10:00:00Z', colaborador_id: 1, ...extra });

test('serviço com padrão: eficiência pela quantidade informada', () => {
  const c = P.calcularApontamento(SERV({ qt_produzida: 40, tempo_unit_seg: EMB }), param);
  assert.equal(c.tpad_seg, 2 * H);
  assert.equal(c.eficiencia, 1);
  assert.equal(c.resultado, P.RESULTADO.DENTRO);
  assert.equal(c.valido, true);
  assert.deepEqual(c.alertas, []);
});

test('serviço sem padrão: só horas, sem alerta', () => {
  const c = P.calcularApontamento(SERV({ qt_produzida: 40, tempo_unit_seg: null }), param);
  assert.equal(c.treal_seg, 2 * H);
  assert.equal(c.resultado, P.RESULTADO.SEM_PADRAO);
  assert.equal(c.valido, false);
  assert.deepEqual(c.alertas, []);
});

test('serviço com padrão e sem quantidade: alerta e fora da eficiência (não usa qt_op)', () => {
  const c = P.calcularApontamento(SERV({ qt_op: 50, qt_produzida: null, tempo_unit_seg: EMB }), param);
  assert.equal(c.qtd, null);
  assert.equal(c.eficiencia, null);
  assert.equal(c.resultado, P.RESULTADO.SEM_QTD);
  assert.equal(c.valido, false);
  assert.ok(c.alertas.includes('QUANTIDADE NÃO INFORMADA'));
});

test('serviço acima de 200%: alerta de quantidade, continua válido; 200% exato não alerta', () => {
  const alto = P.calcularApontamento(SERV({ qt_produzida: 100, tempo_unit_seg: EMB }), param); // 5h em 2h
  assert.equal(alto.eficiencia, 2.5);
  assert.equal(alto.valido, true);
  assert.ok(alto.alertas.includes('EFICIÊNCIA ACIMA DE 200% — confira a quantidade'));
  const limite = P.calcularApontamento(SERV({ qt_produzida: 80, tempo_unit_seg: EMB }), param); // 4h em 2h
  assert.deepEqual(limite.alertas, []);
});

test('OP acima de 200% não ganha o alerta de quantidade (só serviço)', () => {
  const c = P.calcularApontamento({
    inicio_em: '2026-12-01T08:00:00Z', fim_em: '2026-12-01T09:00:00Z', qt_op: 10, tempo_unit_seg: 1080, colaborador_id: 1
  }, param);
  assert.equal(c.eficiencia, 3);
  assert.deepEqual(c.alertas, []);
});

test('serviço em andamento: só tempo decorrido, sem situação', () => {
  const c = P.calcularApontamento(SERV({ fim_em: null, tempo_unit_seg: EMB }), param, new Date('2026-12-01T09:00:00Z'));
  assert.equal(c.status, P.STATUS.ANDAMENTO);
  assert.equal(c.decorrido_seg, H);
  assert.equal(c.situacao, null);
  assert.equal(c.pct_consumido, null);
});

test('painel: serviço fora dos KPIs e da posição do ranking, com colunas e card próprios', () => {
  const mk = (id, colab, horas, extra) => {
    const a = { id, colaborador_id: colab, inicio_em: '2026-12-01T08:00:00Z',
      fim_em: new Date(Date.parse('2026-12-01T08:00:00Z') + horas * H * 1000).toISOString(), ...extra };
    return { ...a, calc: P.calcularApontamento(a, param) };
  };
  const op = { tipo: 'op', produto_codigo: '006188', produto_descricao: 'KIT', qt_op: 10, tempo_unit_seg: (2 * H) / 10 };
  const emb = { tipo: 'servico', servico_id: 1, servico_nome: 'EMBALAGEM', servico_unidade: 'caixas', tempo_unit_seg: EMB };
  const limp = { tipo: 'servico', servico_id: 2, servico_nome: 'LIMPEZA', servico_unidade: 'bancadas', tempo_unit_seg: null };
  const linhas = [
    mk(1, 1, 2, op),                          // Ana: OP eficiência 1
    mk(2, 1, 2, { ...emb, qt_produzida: 20 }), // Ana: 1h de padrão em 2h → 0,5
    mk(3, 2, 3, limp),                        // Bia: só limpeza, sem padrão
    { id: 4, colaborador_id: 2, ...emb, inicio_em: '2026-12-01T08:00:00Z', calc: { status: P.STATUS.ANDAMENTO } }
  ];
  const p = P.montarPainel(linhas, [{ id: 1, nome: 'ANA' }, { id: 2, nome: 'BIA' }], param);
  assert.equal(p.kpis.total_ops, 1);
  assert.equal(p.kpis.em_andamento, 0);
  assert.equal(p.kpis.eficiencia_tipica, 1);
  assert.equal(p.kpis.pct_conclusao, 1); // 1 OP encerrada de 1 OP: serviço não entra no denominador
  assert.deepEqual(p.ranking.map((r) => r.nome), ['ANA', 'BIA']);
  assert.equal(p.ranking[0].ops, 1);
  assert.equal(p.ranking[0].servicos, 1);
  assert.equal(p.ranking[0].horas_servico, 2);
  assert.equal(p.ranking[0].eficiencia_servico, 0.5);
  assert.equal(p.ranking[1].ops, 0);
  assert.equal(p.ranking[1].eficiencia, null);
  assert.equal(p.ranking[1].horas_servico, 3);
  assert.equal(p.ranking[1].eficiencia_servico, null);
  assert.equal(p.produtos.length, 1);
  assert.deepEqual(p.servicos.map((s) => s.servico_nome), ['LIMPEZA', 'EMBALAGEM']);
  assert.equal(p.servicos[0].eficiencia, null);
  assert.ok(Math.abs(p.servicos[0].pct_total - 3 / 7) < 1e-9);
  assert.equal(p.servicos[1].qtd, 20);
  assert.equal(p.servicos[1].unidade, 'caixas');
  assert.equal(p.servicos[1].eficiencia, 0.5);
  assert.equal(p.andamento.length, 1);
});

test('série mensal ignora serviços', () => {
  const a = { tipo: 'op', inicio_em: '2026-12-01T08:00:00Z', fim_em: '2026-12-01T10:00:00Z', qt_op: 10, tempo_unit_seg: 720, colaborador_id: 1 };
  const s = SERV({ qt_produzida: 20, tempo_unit_seg: EMB });
  const linhas = [a, s].map((x) => ({ ...x, calc: P.calcularApontamento(x, param) }));
  const serie = P.serieMensal(linhas, 1, new Date('2026-12-15T12:00:00Z'));
  assert.equal(serie[0].ops, 1);
  assert.equal(serie[0].qtd, 10);
});
