// Carga inicial da Produtividade por OP (migration 156) a partir da planilha do gerente.
//
// Lê docs/Produção/MONITORAMENTO_JIGA_03_V6.xlsx (ou o caminho passado):
//   • EQUIPE                           → tab_prod_prt_colaborador (ativos)
//     nomes que só aparecem no histórico entram INATIVOS (o gestor reativa se for o caso)
//   • TEMPO D PRODUCAO P CADA PRODUTO  → tab_prod_prt_tempo_padrao ("TOTAL para QTDE unidades")
//   • MONITORAMENTO                    → tab_prod_prt_apontamento (origem 'planilha')
//     linha sem início e sem fim não entra (era só planejamento);
//     erro de digitação óbvio ("24/042026", hora "14.49") é corrigido e anotado na observação;
//     OP + produto repetido: vale a 1ª, as demais entram CANCELADAS (motivo registrado).
//
// Antes de gravar, CONFERE o motor (services/producaoProdutividade.js) contra o que o
// Excel calculou: refaz o ranking com a regra da planilha (chave = só o nº da OP) e
// compara a eficiência mediana de cada colaboradora com a aba CALC.
//
// Uso (cwd = api_gnatus_nodejs):
//   node scripts/importar-produtividade-planilha.js [arquivo.xlsx]               → só confere e simula
//   node scripts/importar-produtividade-planilha.js [arquivo.xlsx] --aplicar     → grava
//   ... --aplicar --substituir   → apaga antes os apontamentos de origem 'planilha' (recarga)

require('dotenv').config();
const path = require('path');
const ExcelJS = require('exceljs');
const P = require('../services/producaoProdutividade');

const args = process.argv.slice(2);
const APLICAR = args.includes('--aplicar');
const SUBSTITUIR = args.includes('--substituir');
const arquivo = args.find((a) => !a.startsWith('--')) || path.join(__dirname, '..', '..', 'docs', 'Produção', 'MONITORAMENTO_JIGA_03_V6.xlsx');

const EPOCH = Date.UTC(1899, 11, 30);
const valor = (c) => {
  const v = c && c.value;
  if (v && typeof v === 'object' && !(v instanceof Date)) {
    if (v.formula || v.sharedFormula || 'result' in v) return v.result;
    if (v.richText) return v.richText.map((t) => t.text).join('');
  }
  return v;
};
const texto = (c) => { const v = valor(c); return v == null || typeof v === 'object' ? '' : String(v).trim(); };
// Duração do Excel (Date "1899-12-30T..." ou número de dias) → segundos.
const duracaoSeg = (v) => {
  if (v instanceof Date) return Math.round((v.getTime() - EPOCH) / 1000);
  if (typeof v === 'number' && Number.isFinite(v)) return Math.round(v * 86400);
  return null;
};
// Erros de digitação vistos no histórico: "24/042026" (falta uma barra) e hora "14.49".
const dataDeTexto = (s) => {
  const m = /^(\d{1,2})\/?(\d{2})\/?(\d{4})$/.exec(String(s || '').trim());
  if (!m) return null;
  const d = new Date(Date.UTC(+m[3], +m[2] - 1, +m[1]));
  // "32/06/2026" não existe: não adivinha, deixa para o gestor corrigir.
  return d.getUTCDate() === +m[1] && d.getUTCMonth() === +m[2] - 1 ? d : null;
};
const horaDeTexto = (s) => {
  const m = /^(\d{1,2})[.:,](\d{2})$/.exec(String(s || '').trim());
  return m && +m[1] < 24 && +m[2] < 60 ? new Date(EPOCH + (+m[1] * 3600 + +m[2] * 60) * 1000) : null;
};
// Data (H/J) + hora (I/K) digitadas em horário de Brasília → { em: Date|null, corrigido: texto|null }.
// Sem corrigir (modo Excel): data em texto = inválida; hora que não é hora = 00:00.
const dataHora = (dv, hv, corrigir) => {
  let corrigido = null;
  let d0 = dv instanceof Date ? dv : null;
  if (!d0 && corrigir && dv != null && dv !== '') { d0 = dataDeTexto(dv); if (d0) corrigido = `data "${dv}"`; }
  if (!d0) return { em: null, corrigido: null };
  let h0 = hv instanceof Date && hv.getTime() < Date.UTC(1900, 0, 1) ? hv : null;
  if (!h0 && corrigir && hv != null && hv !== '' && !(hv instanceof Date)) {
    h0 = horaDeTexto(hv);
    if (h0) corrigido = [corrigido, `hora "${hv}"`].filter(Boolean).join(' e ');
  }
  const p = (n) => String(n).padStart(2, '0');
  const hh = h0 ? h0.getUTCHours() : 0; const mm = h0 ? h0.getUTCMinutes() : 0; const ss = h0 ? h0.getUTCSeconds() : 0;
  return {
    em: new Date(`${d0.getUTCFullYear()}-${p(d0.getUTCMonth() + 1)}-${p(d0.getUTCDate())}T${p(hh)}:${p(mm)}:${p(ss)}-03:00`),
    corrigido
  };
};
const nomeNorm = (s) => String(s || '').trim().replace(/\s+/g, ' ').toUpperCase();

async function lerPlanilha() {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(arquivo);

  // Parâmetros
  const ins = wb.getWorksheet('INSTRUÇÕES');
  const param = {
    tolerancia: Number(valor(ins.getCell('D22'))) || 0.1,
    alertaPct: Number(valor(ins.getCell('D23'))) || 0.85,
    limiteDias: Number(valor(ins.getCell('D24'))) || 15
  };

  // Equipe
  const eq = wb.getWorksheet('EQUIPE');
  const equipe = [];
  for (let r = 3; r <= eq.rowCount; r++) { const n = nomeNorm(texto(eq.getCell(`B${r}`))); if (n) equipe.push(n); }

  // Tempos padrão (MATCH do Excel pega a 1ª ocorrência do código)
  const tp = wb.getWorksheet('TEMPO D PRODUCAO P CADA PRODUTO');
  const tempos = new Map();
  const temposDescartados = [];
  for (let r = 2; r <= tp.rowCount; r++) {
    const codRaw = valor(tp.getCell(`B${r}`));
    if (codRaw == null || codRaw === '') continue;
    const cod = P.codProduto(codRaw);
    const total = duracaoSeg(valor(tp.getCell(`F${r}`))) ?? duracaoSeg(valor(tp.getCell(`D${r}`)));
    const qtde = Number(valor(tp.getCell(`G${r}`))) || null;
    const unit = duracaoSeg(valor(tp.getCell(`H${r}`)));
    const func = Number(valor(tp.getCell(`E${r}`))) || null;
    if (tempos.has(cod)) { temposDescartados.push(`${cod} (linha ${r}: código repetido)`); continue; }
    if (!(total > 0) || !(qtde > 0)) { temposDescartados.push(`${cod} (linha ${r}: sem tempo/qtde)`); continue; }
    if (unit != null && Math.abs(total / qtde - unit) > 1) temposDescartados.push(`${cod} (linha ${r}: AVISO unitário ${unit}s ≠ total/qtde ${(total / qtde).toFixed(1)}s — usado total/qtde)`);
    tempos.set(cod, { cod, desc: texto(tp.getCell(`C${r}`)), total, qtde, func });
  }

  // Histórico
  const mon = wb.getWorksheet('MONITORAMENTO');
  const linhas = [];
  for (let r = 4; r <= mon.rowCount; r++) {
    const opRaw = valor(mon.getCell(`A${r}`));
    if (opRaw == null || opRaw === '') continue;
    const H = valor(mon.getCell(`H${r}`)); const J = valor(mon.getCell(`J${r}`));
    const I = valor(mon.getCell(`I${r}`)); const K = valor(mon.getCell(`K${r}`));
    const iniC = dataHora(H, I, true); const fimC = dataHora(J, K, true);
    linhas.push({
      linha: r,
      op: P.numOp(opRaw),
      produto: P.codProduto(valor(mon.getCell(`B${r}`))),
      desc: texto(mon.getCell(`C${r}`)),
      qt_op: Number(valor(mon.getCell(`D${r}`))) || null,
      qt_prod: (() => { const e = valor(mon.getCell(`E${r}`)); return e == null || e === '' ? null : Number(e); })(),
      // como o Excel enxergava (para a conferência)
      inicioExcel: dataHora(H, I, false).em,
      fimExcel: dataHora(J, K, false).em,
      fimExcelInvalido: J != null && J !== '' && !(J instanceof Date),
      // como entra na intranet (digitação corrigida)
      inicio: iniC.em,
      fim: fimC.em,
      corrigido: [iniC.corrigido && `início: ${iniC.corrigido}`, fimC.corrigido && `fim: ${fimC.corrigido}`].filter(Boolean).join('; ') || null,
      inicioTexto: H != null && H !== '' && !(H instanceof Date) && !iniC.em ? String(H) : null,
      fimTexto: J != null && J !== '' && !(J instanceof Date) && !fimC.em ? String(J) : null,
      colab: (() => { const n = nomeNorm(texto(mon.getCell(`M${r}`))); return n && n !== '-' ? n : null; })(),
      obs: texto(mon.getCell(`T${r}`)) || null
    });
  }

  // Ranking que o Excel calculou (aba CALC, colunas Q=nome, R=OPs, U=eficiência) — com o
  // filtro do PAINEL no estado em que o arquivo foi salvo.
  const calc = wb.getWorksheet('CALC');
  const painel = wb.getWorksheet('PAINEL');
  const filtroMes = texto(painel.getCell('C4'));
  const rankingExcel = [];
  for (let r = 2; r <= 17; r++) {
    const n = texto(calc.getCell(`Q${r}`));
    if (n && Number.isFinite(Number(valor(calc.getCell(`U${r}`))))) rankingExcel.push({ nome: nomeNorm(n), ops: Number(valor(calc.getCell(`R${r}`))), ef: Number(valor(calc.getCell(`U${r}`))) });
  }
  return { param, equipe, tempos, temposDescartados, linhas, rankingExcel, filtroMes };
}

function conferir({ param, tempos, linhas, rankingExcel, filtroMes }) {
  // Regra da planilha: só a 1ª ocorrência do Nº da OP vale.
  const vistos = new Set();
  const calculadas = [];
  for (const l of linhas) {
    if (vistos.has(l.op)) continue;
    vistos.add(l.op);
    const t = tempos.get(l.produto);
    // Data de fim digitada como texto: no Excel a OP fica ENCERRADA, mas sem tempo válido
    // (fora da eficiência). Fim = início reproduz isso (tempo zero → inválido).
    const fimExcel = l.fimExcelInvalido ? l.inicioExcel : l.fimExcel;
    const a = {
      colaborador_id: l.colab, colaborador_nome: l.colab, produto_codigo: l.produto, produto_descricao: l.desc,
      inicio_em: l.inicioExcel, fim_em: fimExcel, qt_op: l.qt_op, qt_produzida: l.qt_prod,
      tempo_unit_seg: t ? t.total / t.qtde : null
    };
    if (filtroMes && filtroMes !== 'TODOS' && (!l.inicioExcel || P.mesDe(l.inicioExcel) !== filtroMes)) continue;
    calculadas.push({ ...a, calc: P.calcularApontamento(a, param) });
  }
  // Agrupa por nome (o ranking do Excel é por nome).
  const porNome = new Map();
  for (const c of calculadas) {
    if (c.calc.status !== P.STATUS.ENCERRADO || !c.colaborador_id) continue;
    if (!porNome.has(c.colaborador_id)) porNome.set(c.colaborador_id, []);
    porNome.get(c.colaborador_id).push(c);
  }
  console.log(`\n== Conferência do motor × Excel (filtro de mês salvo no PAINEL: ${filtroMes || 'TODOS'}) ==`);
  let ok = true;
  for (const r of rankingExcel) {
    const ls = porNome.get(r.nome) || [];
    // O Excel não tem o teto de 100% da intranet: confere pela conta bruta.
    const ef = P.mediana(ls.filter((x) => x.calc.valido).map((x) => x.calc.eficiencia_bruta));
    const bate = ef != null && Math.abs(ef - r.ef) < 1e-6 && ls.length === r.ops;
    if (!bate) ok = false;
    console.log(`  ${bate ? 'OK ' : 'DIF'}  ${r.nome.padEnd(48)} Excel: ${r.ops} OPs ef ${(r.ef * 100).toFixed(1)}%   motor: ${ls.length} OPs ef ${ef == null ? '—' : (ef * 100).toFixed(1) + '%'}`);
  }
  return ok;
}

async function main() {
  console.log(`Arquivo: ${arquivo}`);
  const dados = await lerPlanilha();
  const { equipe, tempos, temposDescartados, linhas, param } = dados;

  const ok = conferir(dados);

  // Plano de carga com a regra da intranet (chave OP + produto).
  const chave = new Set();
  const plano = [];
  let semInicio = 0;
  for (const l of linhas) {
    // Só fica de fora a OP que nem começou (sem início e sem fim). Início inválido com
    // fim preenchido entra com alerta "DATA FIM SEM DATA INÍCIO" para o gestor corrigir.
    if (!l.inicio && !l.fim && !l.inicioTexto) { semInicio++; continue; }
    const k = `${l.op}|${l.produto}`;
    const dup = chave.has(k);
    chave.add(k);
    plano.push({ ...l, cancelado: dup, motivo: dup ? `Duplicada na planilha (linha ${l.linha})` : null });
  }
  const nomesHist = [...new Set(plano.map((l) => l.colab).filter(Boolean))];
  const inativos = nomesHist.filter((n) => !equipe.includes(n));

  console.log('\n== Plano de carga ==');
  console.log(`  Parâmetros: tolerância ${param.tolerancia * 100}%, alerta ${param.alertaPct * 100}%, limite ${param.limiteDias} dias`);
  console.log(`  Equipe: ${equipe.length} ativos + ${inativos.length} só no histórico (entram inativos): ${inativos.join(', ') || '—'}`);
  console.log(`  Tempos padrão: ${tempos.size}${temposDescartados.length ? ` (avisos: ${temposDescartados.join('; ')})` : ''}`);
  console.log(`  Apontamentos: ${plano.length} (${plano.filter((p) => p.cancelado).length} duplicados → cancelados); ${semInicio} linha(s) sem início ficam de fora`);
  const semPadrao = [...new Set(plano.filter((p) => !tempos.has(p.produto)).map((p) => p.produto))];
  console.log(`  Produtos apontados sem tempo padrão: ${semPadrao.join(', ') || '—'}`);
  const corr = plano.filter((p) => p.corrigido);
  if (corr.length) console.log(`  Digitação corrigida (fica registrada na observação): ${corr.map((p) => `linha ${p.linha} OP ${p.op} (${p.corrigido})`).join('; ')}`);
  const textos = plano.filter((p) => p.inicioTexto || p.fimTexto);
  if (textos.length) console.log(`  Datas em texto sem conserto (ficam sem fim/início): ${textos.map((p) => `linha ${p.linha} OP ${p.op}`).join('; ')}`);
  const suspeitos = plano.filter((p) => p.inicio && p.fim && (p.fim - p.inicio) / 86400000 > param.limiteDias);
  if (suspeitos.length) console.log(`  Tempo real > ${param.limiteDias} dias (entram com alerta, fora dos indicadores): ${suspeitos.map((p) => `linha ${p.linha} OP ${p.op}`).join('; ')}`);
  const abertos = plano.filter((p) => !p.fim && !p.cancelado);
  console.log(`  Em andamento na planilha: ${abertos.length} (${abertos.map((p) => p.op).join(', ')})`);

  if (!ok) console.log('\n  ⚠ A conferência teve diferença — revise antes de aplicar.');
  if (!APLICAR) { console.log('\nSimulação. Para gravar: --aplicar'); return; }

  const Pg = require('../services/pg');
  await Pg.withTransaction(async (c) => {
    const ja = await c.query(`SELECT COUNT(*)::int n FROM tab_prod_prt_apontamento WHERE origem = 'planilha'`);
    if (ja.rows[0].n && !SUBSTITUIR) throw new Error(`Já há ${ja.rows[0].n} apontamentos da planilha. Use --substituir para recarregar.`);
    if (SUBSTITUIR) await c.query(`DELETE FROM tab_prod_prt_apontamento WHERE origem = 'planilha'`);

    await c.query(`UPDATE tab_prod_prt_param SET tolerancia = $1, alerta_pct = $2, limite_dias = $3, atualizado_em = NOW() WHERE id = 1`,
      [param.tolerancia, param.alertaPct, param.limiteDias]);

    for (const n of equipe) await c.query(`INSERT INTO tab_prod_prt_colaborador (nome, ativo) VALUES ($1, true) ON CONFLICT ((UPPER(nome))) DO NOTHING`, [n]);
    for (const n of inativos) await c.query(`INSERT INTO tab_prod_prt_colaborador (nome, ativo) VALUES ($1, false) ON CONFLICT ((UPPER(nome))) DO NOTHING`, [n]);
    const ids = new Map((await c.query(`SELECT id, UPPER(nome) nome FROM tab_prod_prt_colaborador`)).rows.map((r) => [r.nome, r.id]));

    for (const t of tempos.values()) {
      await c.query(`
        INSERT INTO tab_prod_prt_tempo_padrao (produto_codigo, produto_descricao, tempo_total_seg, qtde_base, qtde_funcionarios)
        VALUES ($1, $2, $3, $4, $5)
        ON CONFLICT (produto_codigo) DO NOTHING`, [t.cod, t.desc, t.total, t.qtde, t.func]);
    }

    for (const l of plano) {
      const obs = [l.obs, l.corrigido ? `Digitação corrigida na carga — ${l.corrigido}` : null, l.inicioTexto ? `Início na planilha: "${l.inicioTexto}"` : null, l.fimTexto ? `Fim na planilha: "${l.fimTexto}"` : null, `Planilha linha ${l.linha}`]
        .filter(Boolean).join(' · ');
      await c.query(`
        INSERT INTO tab_prod_prt_apontamento
          (op_filial, op_protheus, produto_codigo, produto_descricao, qt_op, qt_produzida, colaborador_id,
           inicio_em, fim_em, observacao, origem, cancelado, cancelado_motivo)
        VALUES ('01', $1, $2, $3, $4, $5, $6, $7, $8, $9, 'planilha', $10, $11)`,
      [l.op, l.produto, l.desc, l.qt_op, l.qt_prod != null && l.qt_prod !== l.qt_op ? l.qt_prod : null,
        l.colab ? ids.get(l.colab) : null, l.inicio, l.fim, obs, l.cancelado, l.motivo]);
    }
  });
  console.log('\nGravado.');
  await Pg.pool.end();
}

main().catch((e) => { console.error('ERRO:', e.message); process.exit(1); });
