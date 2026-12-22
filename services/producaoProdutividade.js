// Produtividade da produção (apontamento por OP) — motor de cálculo.
//
// Réplica das regras da planilha do gerente (docs/Produção/MONITORAMENTO_JIGA_03_V6.xlsx,
// aba INSTRUÇÕES), até o módulo RHP absorver este controle:
//
//   • tempo real    = fim − início (tempo CORRIDO: inclui noite e fim de semana — regra herdada)
//   • tempo padrão  = tempo padrão unitário do produto × quantidade produzida
//                     (quantidade produzida vazia = quantidade da OP)
//   • eficiência    = tempo padrão ÷ tempo real, com TETO de 100% (spec 2026-12-22-producao-
//                     eficiencia-teto-100-design.md: "humanamente é impossível passar de 100%").
//                     A conta sem teto fica em eficiencia_bruta. Bruta acima de 1+tol = o tempo
//                     padrão do produto está folgado: marca revisar_padrao (não é alerta).
//   • resultado     = MAIS LENTO   se eficiência < 1−tol;  DENTRO  caso contrário
//                     (com o teto, "MAIS RÁPIDO" não acontece mais)
//   • tempo real acima de LIMITE_DIAS = suspeito: alerta e FORA dos indicadores
//   • eficiência do colaborador/painel = MEDIANA das eficiências das OPs encerradas válidas
//     (a "OP típica": cada OP pesa igual, independente do volume)
//   • OP em andamento: % consumido = decorrido ÷ padrão → ESTOUROU (> 1+tol), ATENÇÃO (≥ alerta), NO PRAZO
//   • produtos e serviços do painel (Σ padrão ÷ Σ real) ficam SEM teto: medem o tempo padrão,
//     não a pessoa. Idem a "Efic. mediana" da aba Tempos padrão (usa eficiencia_bruta).
//   • tempo padrão sugerido (sugerirTempoPadrao) = percentil 25 do tempo real por unidade das
//     OPs plausíveis do produto, com no mínimo 3 OPs — o ritmo dos mais rápidos, não da média.
//
// Diferença consciente em relação à planilha: lá a chave era só o número da OP (a 2ª linha
// de uma OP com dois produtos virava "OP DUPLICADA" e saía dos indicadores). Aqui a chave é
// OP + produto, então as duas contam. Duplicidade de verdade é barrada no banco.
//
// SERVIÇOS SEM OP (embalagem etc., migration 157): mesmo apontamento com tipo = 'servico'.
//   • quantidade = a que a colaboradora informou ao encerrar (não existe "quantidade da OP")
//   • tempo padrão do serviço é OPCIONAL: sem padrão = só horas, sem alerta (é intencional)
//   • com padrão e sem quantidade = alerta e fora da eficiência
//   • quantidade é autodeclarada: eficiência acima de 200% gera alerta para o gestor conferir
//   • em andamento não há "% consumido" (a quantidade só aparece no fim)
//   • KPIs, posição do ranking, produtos e série mensal continuam SÓ com OP; os serviços
//     têm colunas próprias no ranking e um bloco próprio no painel
//
// Funções puras (sem banco) para serem testadas em test/producaoProdutividade.test.js.

const TIPO = { OP: 'op', SERVICO: 'servico' };
const STATUS = { AGUARDANDO: 'AGUARDANDO INÍCIO', ANDAMENTO: 'EM ANDAMENTO', ENCERRADO: 'ENCERRADO' };
const RESULTADO = {
  RAPIDO: 'MAIS RÁPIDO QUE O PADRÃO',
  DENTRO: 'DENTRO DO PADRÃO',
  LENTO: 'MAIS LENTO QUE O PADRÃO',
  SEM_PADRAO: 'SEM TEMPO PADRÃO',
  SEM_QTD: 'SEM QUANTIDADE'
};
const SITUACAO = { ESTOUROU: 'ESTOUROU O PADRÃO', ATENCAO: 'ATENÇÃO', NO_PRAZO: 'NO PRAZO', SEM_PADRAO: 'SEM PADRÃO' };

const PARAM_PADRAO = { tolerancia: 0.10, alertaPct: 0.85, limiteDias: 15 };
const TEMPO_MINIMO_SEG = 60;
const LIMITE_EF_SERVICO = 2; // acima disso a quantidade autodeclarada do serviço é suspeita
const TETO_EFICIENCIA = 1;   // ninguém passa de 100% do tempo padrão
const SUGESTAO_MIN_OPS = 3;
const SUGESTAO_PERCENTIL = 0.25;

const ehServico = (a) => a && a.tipo === TIPO.SERVICO;

const num = (v) => (v == null || v === '' ? null : Number(v));
const ms = (d) => (d == null ? null : new Date(d).getTime());

function mediana(valores) {
  const v = valores.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  if (!v.length) return null;
  const m = Math.floor(v.length / 2);
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
}

// Percentil com interpolação linear entre vizinhos (= percentile_cont do Postgres). p em 0..1.
function percentil(valores, p) {
  const v = valores.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  if (!v.length) return null;
  const pos = (v.length - 1) * p;
  const i = Math.floor(pos);
  return i + 1 < v.length ? v[i] + (pos - i) * (v[i + 1] - v[i]) : v[i];
}

function classificar(eficiencia, tol) {
  if (eficiencia == null) return null;
  if (eficiencia > 1 + tol) return RESULTADO.RAPIDO;
  if (eficiencia < 1 - tol) return RESULTADO.LENTO;
  return RESULTADO.DENTRO;
}

// a = { tipo?, inicio_em, fim_em, qt_op, qt_produzida, tempo_unit_seg, colaborador_id }
// tipo ausente = 'op'. Devolve os campos calculados que a planilha mostrava nas colunas brancas.
function calcularApontamento(a, param = PARAM_PADRAO, agora = new Date()) {
  const tol = num(param.tolerancia) ?? PARAM_PADRAO.tolerancia;
  const limiteSeg = (num(param.limiteDias) ?? PARAM_PADRAO.limiteDias) * 86400;
  const alertaPct = num(param.alertaPct) ?? PARAM_PADRAO.alertaPct;
  const servico = ehServico(a);

  const ini = ms(a.inicio_em);
  const fim = ms(a.fim_em);
  const status = fim != null ? STATUS.ENCERRADO : ini != null ? STATUS.ANDAMENTO : STATUS.AGUARDANDO;

  const qtd = servico ? num(a.qt_produzida) : num(a.qt_produzida) ?? num(a.qt_op);
  const unit = num(a.tempo_unit_seg);
  const temPadrao = unit != null && unit > 0;
  const tpadSeg = temPadrao && qtd != null && qtd > 0 ? unit * qtd : null;

  const out = {
    status, qtd, tpad_seg: tpadSeg, treal_seg: null, eficiencia: null, eficiencia_bruta: null, revisar_padrao: false,
    resultado: null, diferenca_seg: null, valido: false, decorrido_seg: null, pct_consumido: null, situacao: null, alertas: []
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

    if (servico && !temPadrao) {
      out.resultado = RESULTADO.SEM_PADRAO; // serviço só de horas: intencional, sem alerta
    } else if (servico && tpadSeg == null) {
      out.resultado = RESULTADO.SEM_QTD;
      out.alertas.push('QUANTIDADE NÃO INFORMADA');
    } else if (tpadSeg == null) {
      out.resultado = RESULTADO.SEM_PADRAO;
      out.alertas.push('PRODUTO SEM TEMPO PADRÃO');
    } else if (treal > 0) {
      out.diferenca_seg = treal - tpadSeg;
      out.eficiencia_bruta = tpadSeg / treal;
      out.eficiencia = Math.min(out.eficiencia_bruta, TETO_EFICIENCIA);
      out.revisar_padrao = out.eficiencia_bruta > 1 + tol;
      out.resultado = classificar(out.eficiencia, tol);
      // Entra nos indicadores só se o tempo real é plausível (planilha: W>0 e X>0).
      // Abaixo de 1 minuto é toque errado no quiosque (iniciou e encerrou em seguida):
      // regra nova da intranet, a planilha não tinha esse caso.
      out.valido = treal >= TEMPO_MINIMO_SEG && treal <= limiteSeg;
      if (servico && out.eficiencia_bruta > LIMITE_EF_SERVICO) out.alertas.push('EFICIÊNCIA ACIMA DE 200% — confira a quantidade');
    }
  }

  if (status === STATUS.ANDAMENTO) {
    const dec = Math.max(0, (ms(agora) - ini) / 1000);
    out.decorrido_seg = dec;
    if (servico) out.situacao = null; // sem quantidade ainda: só o tempo decorrido
    else if (tpadSeg == null) out.situacao = SITUACAO.SEM_PADRAO;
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
  const limiteSeg = (num(param.limiteDias) ?? PARAM_PADRAO.limiteDias) * 86400;
  const ops = linhas.filter((l) => !ehServico(l));
  const enc = ops.filter((l) => l.calc.status === STATUS.ENCERRADO);
  const validas = enc.filter((l) => l.calc.valido);
  const encServ = linhas.filter((l) => ehServico(l) && l.calc.status === STATUS.ENCERRADO);
  // Tempo real que conta como "horas na bancada": encerrado e dentro de 0 < real ≤ limite.
  const horasOk = (l) => l.calc.treal_seg > 0 && l.calc.treal_seg <= limiteSeg;

  const kpis = {
    total_ops: ops.length,
    encerradas: enc.length,
    em_andamento: ops.filter((l) => l.calc.status === STATUS.ANDAMENTO).length,
    pct_conclusao: ops.length ? enc.length / ops.length : null,
    eficiencia_tipica: mediana(validas.map((l) => l.calc.eficiencia)),
    com_padrao: validas.length,
    no_padrao: validas.filter((l) => noPadraoOuMelhor(l.calc.resultado)).length,
    qtd_produzida: enc.reduce((s, l) => s + (l.calc.qtd || 0), 0)
  };
  kpis.pct_no_padrao = kpis.com_padrao ? kpis.no_padrao / kpis.com_padrao : null;
  kpis.classificacao = classificar(kpis.eficiencia_tipica, tol);

  // Ranking: ordena pela mediana das OPs (não por volume); OPs = tamanho da amostra.
  // Com o teto de 100%, empate é comum: desempata pelo % de OPs no padrão, depois pelo nº de OPs.
  // Serviços ficam em colunas próprias e não mexem na posição; quem só fez serviço
  // aparece no fim (sem eficiência de OP), para o gestor ver as horas.
  const nomes = new Map(equipe.map((e) => [Number(e.id), e.nome]));
  const porColab = new Map();
  const doColab = (l) => {
    const k = Number(l.colaborador_id);
    if (!porColab.has(k)) porColab.set(k, { ops: [], servs: [], nome: l.colaborador_nome });
    return porColab.get(k);
  };
  for (const l of enc) if (l.colaborador_id) doColab(l).ops.push(l);
  for (const l of encServ) if (l.colaborador_id) doColab(l).servs.push(l);
  const ranking = [...porColab.entries()].map(([id, { ops: ls, servs, nome }]) => {
    const v = ls.filter((l) => l.calc.valido);
    const ef = mediana(v.map((l) => l.calc.eficiencia));
    return {
      colaborador_id: id,
      nome: nomes.get(id) || nome || `#${id}`,
      ops: ls.length,
      qtd: ls.reduce((s, l) => s + (l.calc.qtd || 0), 0),
      ops_com_padrao: v.length,
      eficiencia: ef,
      pct_no_padrao: v.length ? v.filter((l) => noPadraoOuMelhor(l.calc.resultado)).length / v.length : null,
      horas_reais: v.reduce((s, l) => s + l.calc.treal_seg, 0) / 3600,
      horas_padrao: v.reduce((s, l) => s + l.calc.tpad_seg, 0) / 3600,
      classificacao: classificar(ef, tol),
      servicos: servs.length,
      horas_servico: servs.filter(horasOk).reduce((s, l) => s + l.calc.treal_seg, 0) / 3600,
      eficiencia_servico: mediana(servs.filter((l) => l.calc.valido).map((l) => l.calc.eficiencia))
    };
  }).sort((a, b) => (b.eficiencia ?? -1) - (a.eficiencia ?? -1) || (b.pct_no_padrao ?? -1) - (a.pct_no_padrao ?? -1)
    || b.ops - a.ops || b.horas_servico - a.horas_servico)
    .map((r, i) => ({ pos: i + 1, ...r }));

  // Produtos que mais consomem tempo (OPs encerradas válidas). Eficiência do produto
  // = Σ padrão ÷ Σ real — quando é muito alta/baixa em todas as OPs, o tempo padrão
  // do cadastro é que está errado (planilha, decisão técnica nº 7).
  const porProd = new Map();
  for (const l of enc) {
    if (!horasOk(l)) continue;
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

  // Serviços: horas, quantidade e eficiência (Σ padrão ÷ Σ real dos que têm padrão e
  // quantidade). % = fatia do tempo da bancada (OPs + serviços encerrados no período).
  const horasBancada = [...enc, ...encServ].filter(horasOk).reduce((s, l) => s + l.calc.treal_seg, 0);
  const porServ = new Map();
  for (const l of encServ) {
    if (!horasOk(l)) continue;
    const k = l.servico_id;
    if (!porServ.has(k)) porServ.set(k, { servico_id: k, servico_nome: l.servico_nome, unidade: l.servico_unidade, apontamentos: 0, qtd: 0, treal: 0, tpad: 0, treal_com_padrao: 0 });
    const s = porServ.get(k);
    s.apontamentos += 1;
    s.treal += l.calc.treal_seg;
    s.qtd += l.calc.qtd || 0;
    if (l.calc.tpad_seg) { s.tpad += l.calc.tpad_seg; s.treal_com_padrao += l.calc.treal_seg; }
  }
  const servicos = [...porServ.values()]
    .sort((a, b) => b.treal - a.treal)
    .map((s) => ({
      servico_id: s.servico_id,
      servico_nome: s.servico_nome,
      unidade: s.unidade,
      apontamentos: s.apontamentos,
      qtd: s.qtd,
      horas_reais: s.treal / 3600,
      eficiencia: s.treal_com_padrao > 0 ? s.tpad / s.treal_com_padrao : null,
      pct_total: horasBancada ? s.treal / horasBancada : null
    }));

  const andamento = linhas
    .filter((l) => l.calc.status === STATUS.ANDAMENTO)
    .sort((a, b) => (b.calc.pct_consumido ?? -1) - (a.calc.pct_consumido ?? -1));

  return { kpis, ranking, produtos, servicos, andamento };
}

// Série mensal (mês do INÍCIO, como na planilha): OPs encerradas e quantidade produzida.
// Serviços não entram.
function serieMensal(linhas, meses = 12, agora = new Date()) {
  const out = [];
  for (let i = meses - 1; i >= 0; i--) {
    const d = new Date(agora.getFullYear(), agora.getMonth() - i, 1);
    out.push({ mes: mesDe(d), ops: 0, qtd: 0, efs: [] });
  }
  const idx = new Map(out.map((o, i) => [o.mes, i]));
  for (const l of linhas) {
    if (ehServico(l) || l.calc.status !== STATUS.ENCERRADO || !l.inicio_em) continue;
    const i = idx.get(mesDe(new Date(l.inicio_em)));
    if (i == null) continue;
    out[i].ops += 1;
    out[i].qtd += l.calc.qtd || 0;
    if (l.calc.valido) out[i].efs.push(l.calc.eficiencia);
  }
  return out.map(({ efs, ...o }) => ({ ...o, eficiencia: mediana(efs) }));
}

// Tempo padrão sugerido para UM produto, a partir das OPs dele (linhas já calculadas).
// Conta OP encerrada com tempo real plausível (1 min ≤ real ≤ limite de dias) e quantidade > 0;
// NÃO exige tempo padrão cadastrado (serve para cadastrar o primeiro). Tempos em segundos por unidade.
function sugerirTempoPadrao(linhas, param = PARAM_PADRAO) {
  const limiteSeg = (num(param.limiteDias) ?? PARAM_PADRAO.limiteDias) * 86400;
  const porUn = linhas
    .filter((l) => !ehServico(l) && l.calc.status === STATUS.ENCERRADO && l.calc.qtd > 0
      && l.calc.treal_seg >= TEMPO_MINIMO_SEG && l.calc.treal_seg <= limiteSeg)
    .map((l) => l.calc.treal_seg / l.calc.qtd);
  return {
    ops: porUn.length,
    real_unit_mediano: mediana(porUn),
    melhor_unit: porUn.length ? Math.min(...porUn) : null,
    sugestao_unit: porUn.length >= SUGESTAO_MIN_OPS ? percentil(porUn, SUGESTAO_PERCENTIL) : null
  };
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
  TIPO, STATUS, RESULTADO, SITUACAO, PARAM_PADRAO, LIMITE_EF_SERVICO, TETO_EFICIENCIA,
  mediana, percentil, classificar, calcularApontamento, montarPainel, serieMensal, sugerirTempoPadrao,
  mesDe, codProduto, numOp
};
