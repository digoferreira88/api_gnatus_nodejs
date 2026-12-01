// Helpers da Produtividade por OP (migration 156). Prefixo "_" = o loader de rotas ignora.

const P = require('../../services/producaoProdutividade');

const PERM_QUIOSQUE = [14004, 14005];
const PERM_GESTOR = [14005];

const usuarioId = (req) => (req.user && req.user[0] ? req.user[0].ID : null);

async function carregarParam(Pg) {
  const r = await Pg.connectAndQuery(`SELECT tolerancia, alerta_pct, limite_dias FROM tab_prod_prt_param WHERE id = 1`, {});
  const p = r[0] || {};
  return {
    tolerancia: p.tolerancia != null ? Number(p.tolerancia) : P.PARAM_PADRAO.tolerancia,
    alertaPct: p.alerta_pct != null ? Number(p.alerta_pct) : P.PARAM_PADRAO.alertaPct,
    limiteDias: p.limite_dias != null ? Number(p.limite_dias) : P.PARAM_PADRAO.limiteDias
  };
}

// Apontamentos (não cancelados por padrão) já com o tempo padrão unitário ATUAL do produto
// (OP) ou do serviço (tipo 'servico', migration 157). O padrão não é congelado na linha:
// corrigir um tempo errado no cadastro corrige o histórico (é assim que a planilha se comporta).
async function carregarApontamentos(Pg, filtros = {}) {
  const cond = [];
  const params = {};
  if (!filtros.incluirCancelados) cond.push('NOT a.cancelado');
  if (filtros.tipo === P.TIPO.OP || filtros.tipo === P.TIPO.SERVICO) { cond.push('a.tipo = @tipo'); params.tipo = filtros.tipo; }
  if (filtros.id) { cond.push('a.id = @id'); params.id = Number(filtros.id); }
  if (filtros.colaboradorId) { cond.push('a.colaborador_id = @cid'); params.cid = Number(filtros.colaboradorId); }
  if (filtros.mes && /^\d{4}-\d{2}$/.test(filtros.mes)) {
    // mês do INÍCIO em horário de Brasília (como a coluna "mes" da planilha)
    cond.push(`to_char(a.inicio_em AT TIME ZONE 'America/Sao_Paulo', 'YYYY-MM') = @mes`);
    params.mes = filtros.mes;
  }
  if (filtros.desde) { cond.push('a.inicio_em >= @desde'); params.desde = filtros.desde; }
  if (filtros.somenteAbertos) cond.push('a.fim_em IS NULL AND a.inicio_em IS NOT NULL');
  if (filtros.busca) {
    cond.push(`(a.op_protheus ILIKE @busca OR a.produto_codigo ILIKE @busca OR a.produto_descricao ILIKE @busca OR s.nome ILIKE @busca)`);
    params.busca = `%${String(filtros.busca).trim()}%`;
  }
  const rows = await Pg.connectAndQuery(`
    SELECT a.id, a.tipo, a.op_filial, a.op_protheus, a.op_item, a.produto_codigo, a.produto_descricao,
           a.servico_id, s.nome AS servico_nome, s.unidade AS servico_unidade,
           a.qt_op, a.qt_produzida, a.colaborador_id, c.nome AS colaborador_nome,
           a.inicio_em, a.fim_em, a.observacao, a.origem, a.cancelado, a.cancelado_motivo,
           a.criado_em, a.atualizado_em,
           CASE WHEN a.tipo = 'servico'
                THEN CASE WHEN s.tempo_total_seg IS NULL THEN NULL ELSE s.tempo_total_seg / s.qtde_base END
                ELSE CASE WHEN t.produto_codigo IS NULL THEN NULL ELSE t.tempo_total_seg / t.qtde_base END
           END AS tempo_unit_seg
      FROM tab_prod_prt_apontamento a
      LEFT JOIN tab_prod_prt_colaborador c ON c.id = a.colaborador_id
      LEFT JOIN tab_prod_prt_tempo_padrao t ON t.produto_codigo = a.produto_codigo
      LEFT JOIN tab_prod_prt_servico s ON s.id = a.servico_id
     ${cond.length ? 'WHERE ' + cond.join(' AND ') : ''}
     ORDER BY a.inicio_em DESC NULLS LAST, a.id DESC`, params);
  return rows;
}

function calcular(rows, param, agora = new Date()) {
  return rows.map((r) => {
    const a = {
      id: r.id, tipo: r.tipo || P.TIPO.OP, op_filial: r.op_filial, op_protheus: r.op_protheus, op_item: r.op_item,
      produto_codigo: r.produto_codigo, produto_descricao: r.produto_descricao,
      servico_id: r.servico_id, servico_nome: r.servico_nome, servico_unidade: r.servico_unidade,
      qt_op: r.qt_op == null ? null : Number(r.qt_op),
      qt_produzida: r.qt_produzida == null ? null : Number(r.qt_produzida),
      colaborador_id: r.colaborador_id, colaborador_nome: r.colaborador_nome,
      inicio_em: r.inicio_em, fim_em: r.fim_em, observacao: r.observacao, origem: r.origem,
      cancelado: r.cancelado, cancelado_motivo: r.cancelado_motivo,
      tempo_unit_seg: r.tempo_unit_seg == null ? null : Number(r.tempo_unit_seg)
    };
    return { ...a, calc: P.calcularApontamento(a, param, agora) };
  });
}

async function registrarLog(Pg, apontamentoId, acao, antes, depois, uid) {
  await Pg.connectAndQuery(`
    INSERT INTO tab_prod_prt_apontamento_log (apontamento_id, acao, antes, depois, feito_por)
    VALUES (@aid, @acao, @antes::jsonb, @depois::jsonb, @uid)`,
  { aid: apontamentoId, acao, antes: antes ? JSON.stringify(antes) : null, depois: depois ? JSON.stringify(depois) : null, uid });
}

// Linhas da OP no Protheus (SC2010). C2_SEQUEN '001' = produto acabado do item; as
// sequências seguintes são subconjuntos e não são apontados aqui.
async function linhasDaOp(Protheus, numOp, filial = '01') {
  return Protheus.connectAndQuery(`
    SELECT RTRIM(c2.C2_NUM) num, RTRIM(c2.C2_ITEM) item, RTRIM(c2.C2_SEQUEN) sequen,
           RTRIM(c2.C2_PRODUTO) produto, RTRIM(sb1.B1_DESC) descricao,
           c2.C2_QUANT quant, c2.C2_QUJE quje, RTRIM(c2.C2_DATRF) datrf,
           RTRIM(c2.C2_EMISSAO) emissao, RTRIM(c2.C2_DATPRF) datprf
      FROM SC2010 c2 WITH (NOLOCK)
      LEFT JOIN SB1010 sb1 WITH (NOLOCK) ON sb1.B1_COD = c2.C2_PRODUTO AND sb1.D_E_L_E_T_ <> '*'
     WHERE c2.D_E_L_E_T_ <> '*' AND RTRIM(c2.C2_FILIAL) = @filial
       AND RTRIM(c2.C2_NUM) = @num AND RTRIM(c2.C2_SEQUEN) = '001'
     ORDER BY c2.C2_ITEM`, { num: numOp, filial });
}

const erro = (res, err, onde) => {
  console.error(`producao/${onde}:`, err);
  return res.status(500).json({ message: 'Erro: ' + err.message });
};

module.exports = { P, PERM_QUIOSQUE, PERM_GESTOR, usuarioId, carregarParam, carregarApontamentos, calcular, registrarLog, linhasDaOp, erro };
