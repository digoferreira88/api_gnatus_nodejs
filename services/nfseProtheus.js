// services/nfseProtheus.js — lê uma NF de serviço (série C) do Protheus e normaliza
// para o formato "nota" que o gerador ABRASF (services/nfseXml.js) consome.
//
// READ-ONLY no Protheus. Fonte: SF2010 (cabeçalho) + SD2010 (itens) + SA1010 (tomador)
// + SB1010 (produto/serviço, p/ descrição e futuro de-para LC116 em B1_CODISS).
//
// ⚠️ ISS vem ZERADO no Protheus (calculado hoje na emissão manual do portal); a
// alíquota/LC116 entram pela config/de-para fiscal, não daqui.

const { montarDiscriminacao } = require('./nfseDiscriminacao');

const trim = (v) => String(v == null ? '' : v).trim();
const N = (v) => Number(v || 0);

// YYYYMMDD -> YYYY-MM-DD
function dataIso(ymd) {
  const s = trim(ymd).replace(/\D/g, '');
  if (s.length !== 8) return '';
  return `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;
}

// Best-effort: separa "RUA X, 123" em { endereco:'RUA X', numero:'123' }. Sem número
// reconhecível → numero 'S/N'. Protheus guarda tudo em A1_END.
// ⚠️ O número final só vale se for DÍGITOS PUROS: a prefeitura de Barretos devolve
// HTTP 500 (não 400) quando o <nro> tem letra (ex.: "6B" de "...104 SALA 6B"). Nesse
// caso caímos em 'S/N' e o endereço COMPLETO (incl. o número real) fica no xLgr.
function splitEndereco(a1end) {
  const s = trim(a1end);
  const m = s.match(/^(.*?)[,\s]+(\d+)\s*$/);
  if (m) return { endereco: trim(m[1]).replace(/,\s*$/, ''), numero: m[2] };
  return { endereco: s, numero: 'S/N' };
}

// Busca UMA nota de serviço e normaliza. Retorna null se não achar.
async function buscarNotaServico(Protheus, { serie = 'C', doc, cliente, loja }) {
  const hdr = await Protheus.connectAndQuery(
    `SELECT TOP 1 RTRIM(F2_DOC) doc, RTRIM(F2_SERIE) serie, F2_EMISSAO emissao,
            RTRIM(F2_CLIENTE) cliente, RTRIM(F2_LOJA) loja, F2_VALBRUT valbrut
       FROM SF2010 WITH (NOLOCK)
      WHERE D_E_L_E_T_ <> '*' AND F2_SERIE = @serie AND RTRIM(F2_DOC) = @doc
        AND F2_CLIENTE = @cliente AND F2_LOJA = @loja`,
    { serie, doc: trim(doc), cliente: trim(cliente), loja: trim(loja) });
  if (!hdr.length) return null;
  const h = hdr[0];

  const sa1 = await Protheus.connectAndQuery(
    `SELECT RTRIM(A1_NOME) nome, RTRIM(A1_CGC) cgc, RTRIM(A1_PESSOA) pessoa,
            RTRIM(A1_END) endereco, RTRIM(A1_BAIRRO) bairro, RTRIM(A1_COD_MUN) codmun,
            RTRIM(A1_EST) uf, RTRIM(A1_CEP) cep, RTRIM(A1_INSCRM) im, RTRIM(A1_EMAIL) email
       FROM SA1010 WITH (NOLOCK)
      WHERE D_E_L_E_T_ <> '*' AND A1_COD = @c AND A1_LOJA = @l`,
    { c: h.cliente, l: h.loja });
  const t = sa1[0] || {};

  // Dados fiscais do serviço vêm do CADASTRO do produto (aba Impostos do Protheus):
  //   B1_CODISS  = Cod.Serv.ISS  → item da lista LC116 (ItemListaServico)
  //   B1_ALIQISS = Alíq. ISS     → alíquota de ISS
  //   B1_TRIBMUN = C. Trib. Mun  → CodigoTributacaoMunicipio (se o município exigir)
  const itensRows = await Protheus.connectAndQuery(
    `SELECT RTRIM(d2.D2_ITEM) item, RTRIM(d2.D2_COD) cod, d2.D2_QUANT quant, d2.D2_TOTAL total, RTRIM(d2.D2_PEDIDO) pedido,
            RTRIM(sb1.B1_DESC) descricao, RTRIM(sb1.B1_CODISS) codiss, RTRIM(sb1.B1_TIPO) tipo,
            sb1.B1_ALIQISS aliqiss, RTRIM(sb1.B1_TRIBMUN) tribmun
       FROM SD2010 d2 WITH (NOLOCK)
       LEFT JOIN SB1010 sb1 WITH (NOLOCK) ON sb1.B1_COD = d2.D2_COD AND sb1.D_E_L_E_T_ <> '*'
      WHERE d2.D_E_L_E_T_ <> '*' AND d2.D2_SERIE = @serie AND RTRIM(d2.D2_DOC) = @doc
        AND d2.D2_CLIENTE = @c AND d2.D2_LOJA = @l
      ORDER BY d2.D2_ITEM`,
    { serie, doc: h.doc, c: h.cliente, l: h.loja });

  const itens = itensRows.map(r => ({
    codigo: trim(r.cod), descricao: trim(r.descricao), quantidade: N(r.quant), valorTotal: N(r.total),
    pedido: trim(r.pedido),                            // D2_PEDIDO (vai no "REF PEDIDO" da descrição)
    itemListaServico: trim(r.codiss),                 // B1_CODISS (LC116)
    aliquota: N(r.aliqiss),                            // B1_ALIQISS
    codigoTributacaoMunicipio: trim(r.tribmun)         // B1_TRIBMUN
  }));

  const end = splitEndereco(t.endereco);
  // Descrição no padrão do fiscal (mensagem fixa / instalação / demais + REF PEDIDO).
  const discriminacao = montarDiscriminacao(itens);

  // ABRASF 2.03: 1 <Servico> por RPS. Se a nota tiver vários serviços, elege o item
  // "principal" (o 1º com LC116 preenchido; senão o de maior valor) p/ LC116/alíquota/
  // cód. município. Campos vazios caem no padrão da config (até o cadastro ser preenchido).
  const itemPrincipal = itens.find(i => i.itemListaServico)
    || itens.slice().sort((a, b) => b.valorTotal - a.valorTotal)[0] || {};

  return {
    origem: { filial: '01', serie: h.serie, doc: h.doc, cliente: h.cliente, loja: h.loja },
    rps: { numero: h.doc, serie: h.serie, tipo: 1 },
    dataEmissao: dataIso(h.emissao),
    competencia: dataIso(h.emissao),
    valorServicos: N(h.valbrut),
    itemListaServico: trim(itemPrincipal.itemListaServico),
    aliquota: itemPrincipal.aliquota > 0 ? itemPrincipal.aliquota : null,
    codigoTributacaoMunicipio: trim(itemPrincipal.codigoTributacaoMunicipio),
    discriminacao,
    itens,
    tomador: {
      cpfCnpj: trim(t.cgc),
      tipoPessoa: trim(t.pessoa) || (trim(t.cgc).replace(/\D/g, '').length === 11 ? 'F' : 'J'),
      razaoSocial: trim(t.nome),
      endereco: end.endereco, numero: end.numero,
      bairro: trim(t.bairro), uf: trim(t.uf), codMunicipio: trim(t.codmun),
      cep: trim(t.cep), inscricaoMunicipal: trim(t.im),
      email: trim(t.email).split(/[;,\s]+/).filter(Boolean)[0] || ''   // 1º e-mail (A1_EMAIL pode ter vários)
    }
  };
}

// Séries de NF de serviço que a Fila lê. Desde 05/11/2026 o fiscal emite na SV; a C
// segue com as notas antigas. Em 19/11/2026 o Protheus trocou a SV pela série 4 (a
// numeração continuou: SV parou na 000060, a 4 começou na 000061). NFSE_SERIES sobrepõe.
function seriesServico() {
  const s = String(process.env.NFSE_SERIES || 'C,SV,4').split(/[;,]/).map((x) => trim(x).toUpperCase()).filter(Boolean);
  return s.length ? [...new Set(s)] : ['C'];
}

// ESPELHO das NFS-e que a Sagil emite pelo Asaas no CNPJ da Gnatus: o Protheus recebe uma
// cópia (séries 4, SV e C) só para a numeração andar junto. A NFS-e JÁ EXISTE — emitir
// pela intranet criaria uma segunda da mesma venda. Marcas: TES 793 com origem 'LF' ou
// F2_XNFSCHV preenchida sem emissão de produção nossa (handoff Diego 29/12/2026).
const TES_ESPELHO = '793';

// `emitidaPorNos` = existe linha EMITIDA de PRODUÇÃO em tab_nfse_emitida (o writeback
// também preenche F2_XNFSCHV, então a chave sozinha não distingue).
function ehEspelho(marca, emitidaPorNos) {
  return Number(marca.tes_espelho) === 1 || (!!trim(marca.chave) && !emitidaPorNos);
}

// Item do espelho: TES 793 E origem 'LF' (a MATA920 grava 'LF'). Sem a origem, uma venda
// comum lançada com a 793 por engano sumiria da Fila e nunca seria emitida.
const ITEM_ESPELHO = `d2.D2_TES = '${TES_ESPELHO}' AND d2.D2_ORIGLAN = 'LF'`;

// Expressão da chave (alias f2 = SF2010). A base TESTE não tem os campos F2_XNFS*: lá só o
// item (TES + origem) identifica o espelho.
async function colunaChave(Protheus) {
  const r = await Protheus.connectAndQuery(`SELECT COL_LENGTH('SF2010', 'F2_XNFSCHV') tam`, {});
  return r[0] && r[0].tam ? 'RTRIM(f2.F2_XNFSCHV)' : "''";
}

// Marcas de UMA nota (trava da emissão). null = nota não encontrada.
// SEM NOLOCK de propósito: o Protheus grava SF2, SD2 (TES) e a chave numa transação só, e
// uma leitura suja veria a nota sem as marcas. Aqui a consulta espera o commit. A Fila
// segue com NOLOCK (a tela não trava; no pior caso o espelho aparece por instantes).
//   - SF2 primeiro e SD2 DEPOIS, em duas consultas: se a SF2 apareceu, o commit já saiu e
//     a SD2 está completa. Na ordem inversa daria "nota sem 793".
//   - filial + CAST p/ varchar: o driver manda nvarchar, que tira o seek do índice
//     (FILIAL+DOC+SERIE) e faria a checagem esperar QUALQUER nota da filial em gravação.
//   - DEADLOCK_PRIORITY LOW: em deadlock cai a checagem (que então não emite), não o
//     faturamento. Vale só nesta consulta, não fica na conexão do pool.
async function buscarMarcaEspelho(Protheus, { filial = '01', serie, doc, cliente, loja }) {
  const p = { filial: trim(filial), serie: trim(serie), doc: trim(doc), cliente: trim(cliente), loja: trim(loja) };
  const chave = await colunaChave(Protheus);
  const nota = await Protheus.connectAndQuery(
    `SET DEADLOCK_PRIORITY LOW;
     SELECT TOP 1 ${chave} chave
       FROM SF2010 f2 WITH (READCOMMITTEDLOCK)
      WHERE f2.F2_FILIAL = CAST(@filial AS varchar(2)) AND f2.F2_DOC = CAST(@doc AS varchar(9))
        AND f2.F2_SERIE = CAST(@serie AS varchar(3)) AND f2.F2_CLIENTE = CAST(@cliente AS varchar(6))
        AND f2.F2_LOJA = CAST(@loja AS varchar(2)) AND f2.D_E_L_E_T_ <> '*'`, p);
  if (!nota.length) return null;
  const item = await Protheus.connectAndQuery(
    `SET DEADLOCK_PRIORITY LOW;
     SELECT TOP 1 1 tes_espelho
       FROM SD2010 d2 WITH (READCOMMITTEDLOCK)
      WHERE d2.D2_FILIAL = CAST(@filial AS varchar(2)) AND d2.D2_DOC = CAST(@doc AS varchar(9))
        AND d2.D2_SERIE = CAST(@serie AS varchar(3)) AND d2.D2_CLIENTE = CAST(@cliente AS varchar(6))
        AND d2.D2_LOJA = CAST(@loja AS varchar(2)) AND d2.D_E_L_E_T_ <> '*' AND ${ITEM_ESPELHO}`, p);
  return { chave: nota[0].chave, tes_espelho: item.length ? 1 : 0 };
}

// Lista as notas de serviço faturadas num período (uma série ou várias).
async function listarNotasServicoPeriodo(Protheus, { serie, series, inicio, fim }) {
  const lista = (series && series.length ? series : [serie || 'C']).map(trim).filter(Boolean);
  const p = { inicio: trim(inicio), fim: trim(fim) };
  lista.forEach((s, i) => { p[`s${i}`] = s; });
  const chave = await colunaChave(Protheus);
  return await Protheus.connectAndQuery(
    `SELECT RTRIM(F2_DOC) doc, RTRIM(F2_SERIE) serie, RTRIM(F2_CLIENTE) cliente,
            RTRIM(F2_LOJA) loja, F2_EMISSAO emissao, F2_VALBRUT valbrut,
            ${chave} chave,
            CASE WHEN EXISTS (SELECT 1 FROM SD2010 d2 WITH (NOLOCK)
                   WHERE d2.D_E_L_E_T_ <> '*' AND d2.D2_FILIAL = f2.F2_FILIAL AND d2.D2_DOC = f2.F2_DOC
                     AND d2.D2_SERIE = f2.F2_SERIE AND d2.D2_CLIENTE = f2.F2_CLIENTE
                     AND d2.D2_LOJA = f2.F2_LOJA AND ${ITEM_ESPELHO}) THEN 1 ELSE 0 END tes_espelho
       FROM SF2010 f2 WITH (NOLOCK)
      WHERE D_E_L_E_T_ <> '*' AND F2_SERIE IN (${lista.map((_, i) => `@s${i}`).join(',')})
        AND F2_EMISSAO BETWEEN @inicio AND @fim
      ORDER BY F2_SERIE, F2_DOC`,
    p);
}

module.exports = { buscarNotaServico, listarNotasServicoPeriodo, seriesServico, splitEndereco, dataIso, buscarMarcaEspelho, ehEspelho };
