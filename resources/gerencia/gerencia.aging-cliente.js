// GET /gerencia/aging-cliente
// Aba "Aging por Cliente" da página de Inadimplência (Gerência) — modelo da
// Controladoria (10/12/2026). Posição de HOJE, ao vivo (sem data-base passada:
// sub-status e observações não têm histórico).
//
// Base = títulos do Contas a Receber com saldo e VENCIDOS (vencimento real
// anterior a hoje — mesma regra do Contas a Receber: E1_VENCREA, ou E1_VENCTO
// se vazio), qualquer filial/natureza. RA e NCC são CRÉDITO do cliente: ficam
// FORA do aging e só entram na linha de conferência
//   vencido do Contas a Receber = aging + RA/NCC.
//
// Cada título leva:
//   - equipe de cobrança = BU do pedido (C5_ZTIPO -> SX5 Z1) -> tab_cobranca_bu_equipe
//   - sub-status do título e a última alteração (data, operador, observação) de
//     tab_cobranca_status_titulo — o mesmo do export "Por título" do Painel de
//     Cobrança. Cruzamento por cliente+loja+prefixo+número+parcela+tipo.
// Faixas, quadros, filtros e o agrupamento por cliente são montados na tela.

const requirePerm = (app) => require('../../middlewares/requirePerm')(app)([10002, 0]);
const { LABELS } = require('../../services/cobrancaStatus');

const trim = (v) => String(v == null ? '' : v).trim();
const CREDITO = new Set(['RA', 'NCC']);
const SEM_EQUIPE = 'Sem equipe';

// data de hoje em Brasília (a VPS roda em UTC) -> 'YYYYMMDD'
const hojeBrasilia = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'America/Sao_Paulo' }).replace(/-/g, '');
const diasEntre = (ymdIni, ymdFim) => {
  const d = (s) => Date.UTC(+s.slice(0, 4), +s.slice(4, 6) - 1, +s.slice(6, 8));
  return Math.round((d(ymdFim) - d(ymdIni)) / 86400000);
};

module.exports = (app) => ({
  verb: 'get',
  route: '/aging-cliente',
  middlewares: [requirePerm(app)],

  handler: async (req, res) => {
    const { Pg, Protheus } = app.services;
    try {
      const hoje = hojeBrasilia();
      const vencReal = `COALESCE(NULLIF(RTRIM(se1.E1_VENCREA), ''), se1.E1_VENCTO)`;
      const sql = `
        SELECT RTRIM(se1.E1_CLIENTE) cod, RTRIM(se1.E1_LOJA) loja,
               RTRIM(COALESCE(NULLIF(RTRIM(sa1.A1_NOME), ''), se1.E1_NOMCLI)) nome,
               RTRIM(se1.E1_PREFIXO) prefixo, RTRIM(se1.E1_NUM) num, RTRIM(se1.E1_PARCELA) parcela,
               RTRIM(se1.E1_TIPO) tipo, ${vencReal} venc, se1.E1_SALDO saldo,
               RTRIM(c5.C5_ZTIPO) bu_cod, RTRIM(bu.X5_DESCRI) bu_nome
          FROM SE1010 se1 WITH (NOLOCK)
          LEFT JOIN SA1010 sa1 WITH (NOLOCK)
            ON sa1.A1_COD = se1.E1_CLIENTE AND sa1.A1_LOJA = se1.E1_LOJA AND sa1.D_E_L_E_T_ <> '*'
          LEFT JOIN SC5010 c5 WITH (NOLOCK)
            ON c5.C5_FILIAL = se1.E1_FILIAL AND RTRIM(c5.C5_NUM) = RTRIM(se1.E1_PEDIDO) AND c5.D_E_L_E_T_ <> '*'
          LEFT JOIN SX5010 bu WITH (NOLOCK)
            ON bu.X5_FILIAL = '  ' AND bu.X5_TABELA = 'Z1' AND RTRIM(bu.X5_CHAVE) = RTRIM(c5.C5_ZTIPO) AND bu.D_E_L_E_T_ <> '*'
         WHERE se1.D_E_L_E_T_ <> '*' AND se1.E1_SALDO > 0
           AND ${vencReal} < @hoje`;

      const [rows, buEquipe, subStatus] = await Promise.all([
        Protheus.connectAndQuery(sql, { hoje }),
        Pg.connectAndQuery(`SELECT bu_codigo, equipe FROM tab_cobranca_bu_equipe`, {}),
        Pg.connectAndQuery(
          `SELECT s.cliente_cod cod, s.cliente_loja loja, s.titulo_prefixo prefixo, s.titulo_num num,
                  s.titulo_parcela parcela, s.titulo_tipo tipo, s.status, s.observacao, s.dt_atualizacao,
                  u.NOME AS user_nome
             FROM tab_cobranca_status_titulo s
             LEFT JOIN tab_intranet_usr u ON u.ID = s.id_user`, {})
      ]);

      const equipeDaBu = new Map(buEquipe.map(r => [trim(r.bu_codigo), trim(r.equipe)]));
      const chave = (...p) => p.map(trim).join('|');
      const subMap = new Map(subStatus.map(r => [chave(r.cod, r.loja, r.prefixo, r.num, r.parcela, r.tipo), r]));

      const clientes = [], idxCliente = new Map();
      const equipes = [], idxEquipe = new Map();
      const idEquipe = (nome) => {
        if (!idxEquipe.has(nome)) { idxEquipe.set(nome, equipes.length); equipes.push(nome); }
        return idxEquipe.get(nome);
      };
      const titulos = [];
      const statusUsados = new Set();
      const conc = { vencidoCR: 0, qtdCR: 0, aging: 0, qtdAging: 0, credito: 0, qtdCredito: 0 };

      for (const r of rows || []) {
        const saldo = Number(r.saldo || 0);
        const tipo = trim(r.tipo).toUpperCase();
        conc.vencidoCR += saldo; conc.qtdCR++;
        if (CREDITO.has(tipo)) { conc.credito += saldo; conc.qtdCredito++; continue; }
        conc.aging += saldo; conc.qtdAging++;

        const cod = trim(r.cod), loja = trim(r.loja), k = `${cod}|${loja}`;
        if (!idxCliente.has(k)) { idxCliente.set(k, clientes.length); clientes.push({ cod, loja, nome: trim(r.nome) || `${cod}-${loja}` }); }

        const buCod = trim(r.bu_cod);
        const buLabel = trim(r.bu_nome) || (buCod ? `${buCod} (Desconhecido)` : '');
        const equipe = (buLabel && equipeDaBu.get(buLabel)) || SEM_EQUIPE;

        const venc = trim(r.venc);
        const t = {
          c: idxCliente.get(k), tipo, prefixo: trim(r.prefixo), num: trim(r.num), parcela: trim(r.parcela),
          venc, dias: diasEntre(venc, hoje), saldo: +saldo.toFixed(2), eq: idEquipe(equipe)
        };
        const st = subMap.get(chave(cod, loja, r.prefixo, r.num, r.parcela, r.tipo));
        if (st) {
          t.st = trim(st.status);
          t.stDt = st.dt_atualizacao;
          if (trim(st.user_nome)) t.stOp = trim(st.user_nome);
          if (trim(st.observacao)) t.stObs = trim(st.observacao);
          statusUsados.add(t.st);
        }
        titulos.push(t);
      }

      const statusLabels = {};
      statusUsados.forEach(s => { statusLabels[s] = LABELS[s] || s; });
      Object.keys(conc).forEach(k => { conc[k] = +Number(conc[k]).toFixed(2); });

      return res.json({
        posicao: { data: hoje, consultadoEm: new Date().toISOString() },
        clientes,
        equipes,
        statusLabels,
        titulos,
        conferencia: conc
      });
    } catch (err) {
      console.error('Erro aging-cliente:', err);
      return res.status(500).json({ message: 'Erro ao montar o aging por cliente: ' + err.message });
    }
  }
});
