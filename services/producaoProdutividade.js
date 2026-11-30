// Produtividade da produção (apontamento por OP) — motor de cálculo.
//
// Réplica das regras da planilha do gerente (docs/Produção/MONITORAMENTO_JIGA_03_V6.xlsx,
// aba INSTRUÇÕES), até o módulo RHP absorver este controle:
//
//   • tempo real    = fim − início (tempo CORRIDO: inclui noite e fim de semana — regra herdada)
//   • tempo padrão  = tempo padrão unitário do produto × quantidade produzida
//                     (quantidade produzida vazia = quantidade da OP)
//   • eficiência    = tempo padrão ÷ tempo real   (1,2 = fez em 20% menos tempo que o padrão)
//   • resultado     = MAIS RÁPIDO  se real < padrão×(1−tol)
//                     MAIS LENTO   se real > padrão×(1+tol)
//                     DENTRO       entre os dois
//   • tempo real acima de LIMITE_DIAS = suspeito: alerta e FORA dos indicadores
//   • eficiência do colaborador/painel = MEDIANA das eficiências das OPs encerradas válidas
//     (a "OP típica": cada OP pesa igual, independente do volume)
//   • OP em andamento: % consumido = decorrido ÷ padrão → ESTOUROU (> 1+tol), ATENÇÃO (≥ alerta), NO PRAZO
//
// Diferença consciente em relação à planilha: lá a chave era só o número da OP (a 2ª linha
// de uma OP com dois produtos virava "OP DUPLICADA" e saía dos indicadores). Aqui a chave é
// OP + produto, então as duas contam. Duplicidade de verdade é barrada no banco.
//
// Funções puras (sem banco) para serem testadas em test/producaoProdutividade.test.js.

const STATUS = { AGUARDANDO: 'AGUARDANDO INÍCIO', ANDAMENTO: 'EM ANDAMENTO', ENCERRADO: 'ENCERRADO' };
const RESULTADO = {
  RAPIDO: 'MAIS RÁPIDO QUE O PADRÃO',
  DENTRO: 'DENTRO DO PADRÃO',
  LENTO: 'MAIS LENTO QUE O PADRÃO',
  SEM_PADRAO: 'SEM TEMPO PADRÃO'
};
const SITUACAO = { ESTOUROU: 'ESTOUROU O PADRÃO', ATENCAO: 'ATENÇÃO', NO_PRAZO: 'NO PRAZO', SEM_PADRAO: 'SEM PADRÃO' };

const PARAM_PADRAO = { tolerancia: 0.10, alertaPct: 0.85, limiteDias: 15 };
const TEMPO_MINIMO_SEG = 60;

const num = (v) => (v == null || v === '' ? null : Number(v));
const ms = (d) => (d == null ? null : new Date(d).getTime());

function mediana(valores) {
  const v = valores.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  if (!v.length) return null;
  const m = Math.floor(v.length / 2);
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
}

function classificar(eficiencia, tol) {
  if (eficiencia == null) return null;
  if (eficiencia > 1 + tol) return RESULTADO.RAPIDO;
  if (eficiencia < 1 - tol) return RESULTADO.LENTO;
  return RESULTADO.DENTRO;
}

// a = { inicio_em, fim_em, qt_op, qt_produzida, tempo_unit_seg, colaborador_id }
// Devolve os campos calculados que a planilha mostrava nas colunas brancas.
function calcularApontamento(a, param = PARAM_PADRAO, agora = new Date()) {
  const tol = num(param.tolerancia) ?? PARAM_PADRAO.tolerancia;
  const limiteSeg = (num(param.limiteDias) ?? PARAM_PADRAO.limiteDias) * 86400;
  const alertaPct = num(param.alertaPct) ?? PARAM_PADRAO.alertaPct;

  const ini = ms(a.inicio_em);
  const fim = ms(a.fim_em);
  const status = fim != null ? STATUS.ENCERRADO : ini != null ? STATUS.ANDAMENTO : STATUS.AGUARDANDO;

  const qtd = num(a.qt_produzida) ?? num(a.qt_op);
  const unit = num(a.tempo_unit_seg);
  const tpadSeg = unit != null && unit > 0 && qtd != null && qtd > 0 ? unit * qtd : null;

  const out = {
    status, qtd, tpad_seg: tpadSeg, treal_seg: null, eficiencia: null, resultado: null,
    diferenca_seg: null, valido: false, decorrido_seg: null, pct_consumido: null, situacao: null, alertas: []
  };

  if (qtd != null && qtd <= 0) out.alertas.push('QUANTIDADE INVÁLIDA');
  if (fim != null && ini == null) out.alertas.push('DATA FIM SEM DATA INÍCIO');

  if (status === STATUS.ENCERRADO && ini != null) {
    const treal = (fim - ini) / 1000;
    out.treal_seg = treal;
    if (treal < 0) out.alertas.push('FIM ANTERIOR AO INÍCIO');
    else if (treal === 0) out.alertas.push('TEMPO REAL ZERADO');
    else if (treal < TEMPO_MINIMO_SEG) out.alertas.push('TEMPO REAL MENOR QUE 1 MINUTO — confira início e fim');
    else if (treal > limiteSeg) out.alertas.push('TEMPO REAL SUSPEITO — confira início e fim');
    if (!a.colaborador_id) out.alertas.push('ENCERRADO SEM COLABORADOR');

    if (tpadSeg == null) {
      out.resultado = RESULTADO.SEM_PADRAO;
      out.alertas.push('PRODUTO SEM TEMPO PADRÃO');
    } else if (treal > 0) {
      out.diferenca_seg = treal - tpadSeg;
      out.eficiencia = tpadSeg / treal;
      out.resultado = classificar(out.eficiencia, tol);
      // Entra nos indicadores só se o tempo real é plausível (planilha: W>0 e X>0).
      // Abaixo de 1 minuto é toque errado no quiosque (iniciou e encerrou em seguida):
      // regra nova da intranet, a planilha não tinha esse caso.
      out.valido = treal >= TEMPO_MINIMO_SEG && treal <= limiteSeg;
    }
  }

  if (status === STATUS.ANDAMENTO) {
    const dec = Math.max(0, (ms(agora) - ini) / 1000);
    out.decorrido_seg = dec;
    if (tpadSeg == null) out.situacao = SITUACAO.SEM_PADRAO;
    else {
      out.pct_consumido = dec / tpadSeg;
      out.situacao = out.pct_consumido > 1 + tol ? SITUACAO.ESTOUROU
        : out.pct_consumido >= alertaPct ? SITUACAO.ATENCAO : SITUACAO.NO_PRAZO;
    }
  }
  return out;
}

const noPadraoOuMelhor = (r) => r === RESULTADO.DENTRO || r === RESULTADO.RAPIDO;

// linhas = apontamentos JÁ calculados ({ ...a, calc }), já filtrados por período/colaborador.
// equipe = [{ id, nome }] para nomear o ranking.
function montarPainel(linhas, equipe = [], param = PARAM_PADRAO) {
  const tol = num(param.tolerancia) ?? PARAM_PADRAO.tolerancia;
  const enc = linhas.filter((l) => l.calc.status === STATUS.ENCERRADO);
  const validas = enc.filter((l) => l.calc.valido);

  const kpis = {
    total_ops: linhas.length,
    encerradas: enc.length,
    em_andamento: linhas.filter((l) => l.calc.status === STATUS.ANDAMENTO).length,
    pct_conclusao: linhas.length ? enc.length / linhas.length : null,
    eficiencia_tipica: mediana(validas.map((l) => l.calc.eficiencia)),
    com_padrao: validas.length,
    no_padrao: validas.filter((l) => noPadraoOuMelhor(l.calc.resultado)).length,
    qtd_produzida: enc.reduce((s, l) => s + (l.calc.qtd || 0), 0)
  };
  kpis.pct_no_padrao = kpis.com_padrao ? kpis.no_padrao / kpis.com_padrao : null;
  kpis.classificacao = classificar(kpis.eficiencia_tipica, tol);

  // Ranking: ordena pela mediana (não por volume); OPs = tamanho da amostra.
  const nomes = new Map(equipe.map((e) => [Number(e.id), e.nome]));
  const porColab = new Map();
  for (const l of enc) {
    if (!l.colaborador_id) continue;
    const k = Number(l.colaborador_id);
    if (!porColab.has(k)) porColab.set(k, []);
    porColab.get(k).push(l);
  }
  const ranking = [...porColab.entries()].map(([id, ls]) => {
    const v = ls.filter((l) => l.calc.valido);
    const ef = mediana(v.map((l) => l.calc.eficiencia));
    return {
      colaborador_id: id,
      nome: nomes.get(id) || ls[0].colaborador_nome || `#${id}`,
      ops: ls.length,
      qtd: ls.reduce((s, l) => s + (l.calc.qtd || 0), 0),
      ops_com_padrao: v.length,
      eficiencia: ef,
      pct_no_padrao: v.length ? v.filter((l) => noPadraoOuMelhor(l.calc.resultado)).length / v.length : null,
      horas_reais: v.reduce((s, l) => s + l.calc.treal_seg, 0) / 3600,
      horas_padrao: v.reduce((s, l) => s + l.calc.tpad_seg, 0) / 3600,
      classificacao: classificar(ef, tol)
    };
  }).sort((a, b) => (b.eficiencia ?? -1) - (a.eficiencia ?? -1) || b.ops - a.ops)
    .map((r, i) => ({ pos: i + 1, ...r }));

  // Produtos que mais consomem tempo (OPs encerradas válidas). Eficiência do produto
  // = Σ padrão ÷ Σ real — quando é muito alta/baixa em todas as OPs, o tempo padrão
  // do cadastro é que está errado (planilha, decisão técnica nº 7).
  const porProd = new Map();
  for (const l of enc) {
    if (!(l.calc.treal_seg > 0) || l.calc.treal_seg > (num(param.limiteDias) ?? 15) * 86400) continue;
    const k = l.produto_codigo;
    if (!porProd.has(k)) porProd.set(k, { produto_codigo: k, produto_descricao: l.produto_descricao, ops: 0, treal: 0, tpad: 0, treal_com_padrao: 0 });
    const p = porProd.get(k);
    p.ops += 1;
    p.treal += l.calc.treal_seg;
    if (l.calc.tpad_seg) { p.tpad += l.calc.tpad_seg; p.treal_com_padrao += l.calc.treal_seg; }
  }
  const totalReal = [...porProd.values()].reduce((s, p) => s + p.treal, 0);
  const produtos = [...porProd.values()]
    .sort((a, b) => b.treal - a.treal)
    .map((p) => ({
      produto_codigo: p.produto_codigo,
      produto_descricao: p.produto_descricao,
      ops: p.ops,
      horas_reais: p.treal / 3600,
      eficiencia: p.treal_com_padrao > 0 ? p.tpad / p.treal_com_padrao : null,
      pct_total: totalReal ? p.treal / totalReal : null
    }));

  const andamento = linhas
    .filter((l) => l.calc.status === STATUS.ANDAMENTO)
    .sort((a, b) => (b.calc.pct_consumido ?? -1) - (a.calc.pct_consumido ?? -1));

  return { kpis, ranking, produtos, andamento };
}

// Série mensal (mês do INÍCIO, como na planilha): OPs encerradas e quantidade produzida.
function serieMensal(linhas, meses = 12, agora = new Date()) {
  const out = [];
  for (let i = meses - 1; i >= 0; i--) {
    const d = new Date(agora.getFullYear(), agora.getMonth() - i, 1);
    out.push({ mes: mesDe(d), ops: 0, qtd: 0, efs: [] });
  }
  const idx = new Map(out.map((o, i) => [o.mes, i]));
  for (const l of linhas) {
    if (l.calc.status !== STATUS.ENCERRADO || !l.inicio_em) continue;
    const i = idx.get(mesDe(new Date(l.inicio_em)));
    if (i == null) continue;
    out[i].ops += 1;
    out[i].qtd += l.calc.qtd || 0;
    if (l.calc.valido) out[i].efs.push(l.calc.eficiencia);
  }
  return out.map(({ efs, ...o }) => ({ ...o, eficiencia: mediana(efs) }));
}

// 'YYYY-MM' no fuso de Brasília (a VPS roda em UTC).
function mesDe(d) {
  const p = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit' }).formatToParts(d);
  return `${p.find((x) => x.type === 'year').value}-${p.find((x) => x.type === 'month').value}`;
}

// Produto do Protheus tem 6 dígitos ('6188' → '006188').
const codProduto = (c) => {
  const s = String(c == null ? '' : c).trim();
  return /^\d+$/.test(s) && s.length < 6 ? s.padStart(6, '0') : s;
};
const numOp = (c) => {
  const s = String(c == null ? '' : c).trim();
  return /^\d+$/.test(s) && s.length < 6 ? s.padStart(6, '0') : s;
};

module.exports = {
  STATUS, RESULTADO, SITUACAO, PARAM_PADRAO,
  mediana, classificar, calcularApontamento, montarPainel, serieMensal, mesDe, codProduto, numOp
};
