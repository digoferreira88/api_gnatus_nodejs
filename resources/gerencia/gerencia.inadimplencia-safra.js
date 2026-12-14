// GET /gerencia/inadimplencia-safra
// Visão DIRETORIA da inadimplência: % sobre a SAFRA = mês/ano de emissão do
// PEDIDO de venda (C5_EMISSAO; fallback = emissão do título quando não há
// pedido). Para cada canal (C5_ZTIPO agrupado) x MÊS da safra (e o acumulado do
// ano) calcula:
//   - faturado  = SUM(E1_VALOR) dos títulos da safra (denominador)
//   - vencido   = SUM(E1_SALDO) em aberto e vencido hoje
//   - aberto    = SUM(E1_SALDO) em aberto (vencido + a vencer)
//   e as versões "sem acordos".
// Regra pelo SUB-STATUS DO TÍTULO (tab_cobranca_status_titulo), como a equipe de
// Cobrança trabalha — o status do CLIENTE não entra mais (14/12/2026):
//   - FORA da análise (sai das vendas E da inadimplência): Solicitação de baixa
//     CR, Distrato, Devolução, Ajuste interno, Acordo jurídico;
//   - descontado só do "Sem acordos" (fica no Total): Acordo em andamento,
//     Contrato de Confissão de Dívida, Retenção.
// Lista FIXA aqui (não segue o filtro escondido da gestora no Painel de Cobrança).
//
// Filtros (10/12/2026) — todos de MÚLTIPLA seleção, lista separada por vírgula;
// vazio = todos. O código vazio no Protheus é enviado como "-".
//   ?formas=4,3   E1_FORMAPG (forma de pagamento do título)
//   ?tipos=NF,BOL E1_TIPO (tipo do título; RA e NCC nunca entram)
//   ?bus=COV,DIG  C5_ZTIPO (BU do pedido)
//   ?forma=4      legado (filtro único) — só vale se ?formas não vier.
// A consulta agrupa por mês x BU x forma x tipo e os filtros são aplicados aqui
// no Node: as listas de opções (opcoes.*) saem do MESMO resultado — todas as
// opções do período, com o R$ de cada uma já filtrado pelos outros dois filtros.
// Mantém o dashboard de Cobrança intacto — é uma visão paralela em Gerência.

const requirePerm = (app) => require('../../middlewares/requirePerm')(app)([10002, 0]);
const trim = (v) => String(v == null ? '' : v).trim();
const num = (v) => Number(v || 0);

// C5_ZTIPO -> canal (tabela Z1 do Protheus). Códigos não mapeados caem em "Outros".
const CANAL = {
  COA: 'Atacado', COR: 'Corporativo', COV: 'Varejo', DIG: 'Digital', REP: 'Representação',
  FSH: 'Franquias', FRA: 'Franquias', FEX: 'Franquias', TFQ: 'Franquias', FGA: 'Franquias',
  ASS: 'Assistência Técnica', POS: 'Assistência Técnica',
  LIC: 'Licitação', OUT: 'Outros', RDC: 'Outros', GSH: 'Outros'
};
// Códigos não-comerciais — fora do cálculo (devoluções, eventos, ajustes).
const EXCLUIR = new Set(['DVA', 'DVC', 'DVR', 'DVT', 'DVV', 'S24', 'S25', 'RED', 'IND', 'GSV']);
const ORDEM_CANAIS = ['Atacado', 'Corporativo', 'Varejo', 'Digital', 'Representação', 'Franquias', 'Assistência Técnica', 'Licitação', 'Outros'];
// Fallback do nome da forma (SX5 Z2 usa os mesmos códigos do E1_FORMAPG).
const FORMAS_PADRAO = {
  1: 'CHEQUE', 2: 'DINHEIRO', 3: 'CARTAO', 4: 'BOLETO', 6: 'FINANCIAMENTO', 7: 'CARTAO BNDES',
  8: 'BONIFICACAO', 9: 'CONSIGNADO', A: 'FUTURO GARANTIDO', B: 'ANTECIPACAO PARCELADA'
};
const VAZIO = '-';   // código em branco no Protheus (título sem forma / sem pedido)

const lista = (v) => String(v == null ? '' : v).split(',').map(s => s.trim()).filter(Boolean);

// Sub-status do título (valores de services/cobrancaStatus.js)
const SUB_FORA = ['SOLICITACAO_BAIXA_CR', 'DISTRATO', 'DEVOLUCAO', 'AJUSTE_INTERNO', 'ACORDO_JURIDICO'];
const SUB_ACORDO = ['ACORDO_EM_ANDAMENTO', 'CONFISSAO_DIVIDA', 'RETENCAO'];
// Chave do título: valores entram literais no SQL, então só alfanumérico
// (mesma regra de services/cobrancaFiltroEscondido.js).
const san = (v) => trim(v).replace(/[^A-Za-z0-9]/g, '');
const chaveTitulo = (r) =>
  [r.cliente_cod, r.cliente_loja, r.titulo_prefixo, r.titulo_num, r.titulo_parcela, r.titulo_tipo].map(san).join('|');

module.exports = (app) => ({
  verb: 'get',
  route: '/inadimplencia-safra',
  middlewares: [requirePerm(app)],

  handler: async (req, res) => {
    const { Pg, Protheus } = app.services;
    try {
      const hoje = new Date();
      const anoAtual = hoje.getFullYear();
      let anoMax = Number(req.query.anoMax) || anoAtual;
      let anoMin = Number(req.query.anoMin) || 2025;
      if (anoMin > anoMax) [anoMin, anoMax] = [anoMax, anoMin];
      const formas = req.query.formas !== undefined ? lista(req.query.formas) : lista(req.query.forma);
      const tipos = lista(req.query.tipos);
      const bus = lista(req.query.bus).map(s => s.toUpperCase());

      // anos e meses exibidos (ano corrente só até o mês corrente)
      const anos = [];
      const meses = {};
      const mesAtual = anoAtual * 100 + (hoje.getMonth() + 1);
      for (let a = anoMin; a <= anoMax; a++) {
        const ms = [];
        for (let m = 1; m <= 12; m++) if (a * 100 + m <= mesAtual) ms.push(String(a * 100 + m));
        if (ms.length) { anos.push(String(a)); meses[String(a)] = ms; }
      }

      // 1) sub-status dos TÍTULOS: os de SUB_FORA saem da análise inteira; os de
      //    SUB_ACORDO ficam no Total e são descontados do "Sem acordos".
      const subRows = await Pg.connectAndQuery(
        `SELECT cliente_cod, cliente_loja, titulo_prefixo, titulo_num, titulo_parcela, titulo_tipo,
                UPPER(TRIM(status)) status
           FROM tab_cobranca_status_titulo
          WHERE UPPER(TRIM(status)) IN (${[...SUB_FORA, ...SUB_ACORDO].map(s => `'${s}'`).join(', ')})`, {});
      const setFora = new Set(SUB_FORA);
      const marca = new Map();          // chave do título -> 'F' (fora) | 'A' (acordo)
      const clientesMarcados = new Set();
      for (const r of subRows || []) {
        marca.set(chaveTitulo(r), setFora.has(r.status) ? 'F' : 'A');
        if (san(r.cliente_cod)) clientesMarcados.add(san(r.cliente_cod));
      }

      // Safra = MÊS DO PEDIDO DE VENDA (C5_EMISSAO). Fallback p/ a emissão do
      // título quando não há pedido vinculado (títulos avulsos/financeiros).
      const dataSafra = `CASE WHEN c5.C5_EMISSAO IS NOT NULL AND LEN(RTRIM(c5.C5_EMISSAO)) = 8 THEN c5.C5_EMISSAO ELSE se1.E1_EMISSAO END`;
      const grupo = `LEFT(${dataSafra}, 6), RTRIM(c5.C5_ZTIPO), RTRIM(se1.E1_FORMAPG), RTRIM(se1.E1_TIPO)`;
      const colsGrupo = `LEFT(${dataSafra}, 6) mes, RTRIM(c5.C5_ZTIPO) bu, RTRIM(se1.E1_FORMAPG) forma, RTRIM(se1.E1_TIPO) tipo`;
      const VENC = `CASE WHEN se1.E1_SALDO > 0 AND se1.E1_VENCREA <= GETDATE() THEN se1.E1_SALDO ELSE 0 END`;
      const ABER = `CASE WHEN se1.E1_SALDO > 0 THEN se1.E1_SALDO ELSE 0 END`;
      const base = `
          FROM SE1010 se1 WITH (NOLOCK)
          LEFT JOIN SC5010 c5 WITH (NOLOCK)
            ON c5.C5_FILIAL = se1.E1_FILIAL AND RTRIM(c5.C5_NUM) = RTRIM(se1.E1_PEDIDO) AND c5.D_E_L_E_T_ <> '*'
         WHERE se1.D_E_L_E_T_ <> '*' AND RTRIM(se1.E1_TIPO) NOT IN ('RA','NCC')
           AND LEFT(${dataSafra}, 4) BETWEEN @anoMin AND @anoMax`;
      // agregado do período (sem sub-status: a lista de títulos dentro do SQL
      // deixava a consulta ~10x mais lenta)
      const sql = `SELECT ${colsGrupo}, SUM(se1.E1_VALOR) faturado, SUM(${VENC}) vencido, SUM(${ABER}) aberto
        ${base}
         GROUP BY ${grupo}`;
      // títulos dos clientes com algum sub-status da regra — o ajuste é feito no Node
      const sqlMarcados = clientesMarcados.size ? `SELECT ${colsGrupo},
               RTRIM(se1.E1_CLIENTE) cliente_cod, RTRIM(se1.E1_LOJA) cliente_loja, RTRIM(se1.E1_PREFIXO) titulo_prefixo,
               RTRIM(se1.E1_NUM) titulo_num, RTRIM(se1.E1_PARCELA) titulo_parcela, RTRIM(se1.E1_TIPO) titulo_tipo,
               se1.E1_VALOR faturado, ${VENC} vencido, ${ABER} aberto
        ${base}
           AND se1.E1_CLIENTE IN (${[...clientesMarcados].map(c => `'${c}'`).join(',')})` : null;
      const params = { anoMin: String(anoMin), anoMax: String(anoMax) };
      const [rows, marcadosRows, sx5] = await Promise.all([
        Protheus.connectAndQuery(sql, params),
        sqlMarcados ? Protheus.connectAndQuery(sqlMarcados, params) : [],
        Protheus.connectAndQuery(
          `SELECT RTRIM(X5_TABELA) tabela, RTRIM(X5_CHAVE) chave, RTRIM(X5_DESCRI) descri
             FROM SX5010 WITH (NOLOCK)
            WHERE X5_TABELA IN ('Z1', 'Z2', '05') AND D_E_L_E_T_ <> '*'
            ORDER BY X5_FILIAL`, {})
      ]);

      // ajuste por grupo (mês|BU|forma|tipo): FORA sai de tudo; ACORDO só do "Sem acordos"
      const chaveGrupo = (r) => [trim(r.mes), trim(r.bu).toUpperCase(), trim(r.forma).toUpperCase(), trim(r.tipo).toUpperCase()].join('|');
      const ajuste = new Map();
      const noPeriodo = { fora: 0, acordo: 0 };
      for (const t of marcadosRows || []) {
        const m = marca.get(chaveTitulo(t));
        if (!m) continue;
        const g = chaveGrupo(t);
        if (!ajuste.has(g)) ajuste.set(g, { faturado: 0, vencido: 0, aberto: 0, vencidoAcordo: 0, abertoAcordo: 0 });
        const a = ajuste.get(g);
        if (m === 'F') {
          a.faturado += num(t.faturado); a.vencido += num(t.vencido); a.aberto += num(t.aberto); noPeriodo.fora++;
        } else {
          a.vencidoAcordo += num(t.vencido); a.abertoAcordo += num(t.aberto); noPeriodo.acordo++;
        }
      }

      // nomes amigáveis: Z1 = BU, Z2 = forma de pagamento, 05 = tipo de título
      const nomes = { Z1: {}, Z2: {}, '05': {} };
      for (const r of sx5 || []) {
        const t = trim(r.tabela), k = trim(r.chave).toUpperCase(), d = trim(r.descri);
        if (nomes[t] && d && !nomes[t][k]) nomes[t][k] = d;
      }

      // 2) universo de opções (sem filtro) + agregação (com filtro)
      const cell = () => ({ faturado: 0, vencido: 0, aberto: 0, vencidoSA: 0, abertoSA: 0 });
      const soma = (alvo, v) => {
        alvo.faturado += v.faturado; alvo.vencido += v.vencido; alvo.aberto += v.aberto;
        alvo.vencidoSA += v.vencidoSA; alvo.abertoSA += v.abertoSA;
      };
      const opForma = new Map(), opTipo = new Map(), opBu = new Map();
      const conta = (mapa, cod, extra, fat, entra) => {
        if (!mapa.has(cod)) mapa.set(cod, { cod, ...extra, faturado: 0, ordem: 0 });
        const o = mapa.get(cod);
        o.ordem += fat;                  // total do período: ordem estável da lista
        if (entra) o.faturado += fat;    // valor exibido: já com os outros filtros
      };
      const setFormas = new Set(formas), setTipos = new Set(tipos.map(s => s.toUpperCase())), setBus = new Set(bus);

      const canais = new Map();   // canal -> { porAno: {ano: cell}, porMes: {mes: cell} }
      const totalAno = {}, totalMes = {};
      anos.forEach(a => { totalAno[a] = cell(); meses[a].forEach(m => { totalMes[m] = cell(); }); });
      const geral = cell();

      for (const r of rows || []) {
        const buCod = trim(r.bu).toUpperCase();
        if (EXCLUIR.has(buCod)) continue;
        const mes = trim(r.mes), ano = mes.slice(0, 4);
        if (!totalMes[mes]) continue;
        const canal = CANAL[buCod] || 'Outros';
        const bu = buCod || VAZIO;
        const forma = trim(r.forma).toUpperCase() || VAZIO;
        const tipo = trim(r.tipo).toUpperCase() || VAZIO;
        const aj = ajuste.get(chaveGrupo(r));
        const fat = num(r.faturado) - (aj ? aj.faturado : 0);
        const venc = num(r.vencido) - (aj ? aj.vencido : 0);
        const ab = num(r.aberto) - (aj ? aj.aberto : 0);
        // grupo que só tinha títulos fora da análise: some (como se nem existisse)
        if (aj && Math.abs(fat) < 0.005 && Math.abs(ab) < 0.005) continue;
        const v = { faturado: fat, vencido: venc, aberto: ab,
          vencidoSA: venc - (aj ? aj.vencidoAcordo : 0), abertoSA: ab - (aj ? aj.abertoAcordo : 0) };

        // toda opção do período aparece na lista; o valor ao lado dela respeita
        // os OUTROS dois filtros (ex.: R$ da BU já considera forma e tipo marcados)
        const okForma = !setFormas.size || setFormas.has(forma);
        const okTipo = !setTipos.size || setTipos.has(tipo);
        const okBu = !setBus.size || setBus.has(bu);
        conta(opForma, forma, {}, fat, okTipo && okBu);
        conta(opTipo, tipo, {}, fat, okForma && okBu);
        conta(opBu, bu, { canal }, fat, okForma && okTipo);

        if (!okForma || !okTipo || !okBu) continue;

        if (!canais.has(canal)) {
          const porAno = {}, porMes = {};
          anos.forEach(a => { porAno[a] = cell(); meses[a].forEach(m => { porMes[m] = cell(); }); });
          canais.set(canal, { porAno, porMes });
        }
        const c = canais.get(canal);
        soma(c.porMes[mes], v); soma(c.porAno[ano], v);
        soma(totalMes[mes], v); soma(totalAno[ano], v);
        soma(geral, v);
      }

      const pct = (n, d) => d > 0 ? +(n / d * 100).toFixed(2) : 0;
      const fmtCell = (x) => ({
        faturado: +x.faturado.toFixed(2), vencido: +x.vencido.toFixed(2), aberto: +x.aberto.toFixed(2),
        vencidoSA: +x.vencidoSA.toFixed(2), abertoSA: +x.abertoSA.toFixed(2),
        pctVencido: pct(x.vencido, x.faturado), pctAberto: pct(x.aberto, x.faturado),
        pctVencidoSA: pct(x.vencidoSA, x.faturado), pctAbertoSA: pct(x.abertoSA, x.faturado)
      });
      const fmtMapa = (m) => { const o = {}; Object.keys(m).forEach(k => { o[k] = fmtCell(m[k]); }); return o; };

      const ordemCanal = (c) => (ORDEM_CANAIS.indexOf(c) + 1) || 99;
      const canaisOut = [...canais.entries()]
        .sort((a, b) => ordemCanal(a[0]) - ordemCanal(b[0]))
        .map(([canal, c]) => ({ canal, porAno: fmtMapa(c.porAno), porMes: fmtMapa(c.porMes) }));

      const opcao = (o, nome) => ({ cod: o.cod, canal: o.canal, nome, faturado: +o.faturado.toFixed(2), ordem: o.ordem });
      const porValor = (a, b) => b.ordem - a.ordem;
      const opcoes = {
        formas: [...opForma.values()].map(o => opcao(o,
          o.cod === VAZIO ? 'Não informada' : (nomes.Z2[o.cod] || FORMAS_PADRAO[o.cod] || o.cod))).sort(porValor),
        tipos: [...opTipo.values()].map(o => opcao(o,
          o.cod === VAZIO ? 'Não informado' : `${o.cod} — ${nomes['05'][o.cod] || 'sem descrição'}`)).sort(porValor),
        bus: [...opBu.values()].map(o => opcao(o,
          o.cod === VAZIO ? 'Sem BU (título sem pedido)' : (nomes.Z1[o.cod] || `${o.cod} (Desconhecido)`)))
          .sort((a, b) => ordemCanal(a.canal) - ordemCanal(b.canal) || porValor(a, b))
      };
      Object.values(opcoes).forEach(l => l.forEach(o => { delete o.ordem; if (o.canal === undefined) delete o.canal; }));

      return res.json({
        anos,
        meses,
        filtros: { formas, tipos, bus },
        opcoes,
        // nº de títulos com sub-status da regra no período (antes dos filtros de tela) — conferência
        subStatus: { titulosFora: noPeriodo.fora, titulosAcordo: noPeriodo.acordo },
        canais: canaisOut,
        total: fmtMapa(totalAno),
        totalMes: fmtMapa(totalMes),
        geral: fmtCell(geral)
      });
    } catch (err) {
      console.error('Erro inadimplencia-safra:', err);
      return res.status(500).json({ message: 'Erro ao calcular inadimplência por safra: ' + err.message });
    }
  }
});
