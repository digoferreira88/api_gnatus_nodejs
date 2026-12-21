// services/boletoAdotar.js
//
// "Adota" títulos REGISTRADOS na SE1 do Protheus que ainda não passaram pelo
// fluxo de lotes da intranet (borderô feito direto no Protheus / remessa externa).
// Cria um lote RETORNADO retroativo por carteira (banco+agência+conta) e popula
// tab_boleto_envio_lote_titulo + tab_boleto_envio_lote_retorno pra que esses
// títulos passem a aparecer em "Disparar boletos".
//
// Critério SE1 (título elegível):
//   E1_OCORREN '02' ou '21' (entrada confirmada pelo banco; o Itaú grava 21) ·
//   E1_NUMBCO<>'' (nosso número atribuído) · E1_STATUS='A' (aberto) · E1_VALOR>0
//
// Idempotente: só adota títulos que nenhum lote VIVO da intranet cobre. Pode
// rodar várias vezes sem duplicar. Não seguram o título: lote que nunca virou
// borderô (ERRO_PROTHEUS, CANCELADO — nenhum dos dois pode ser reenviado) e
// lote de onde o título saiu para outro banco (retorno TRANSFERIDO).
// Caso que levou à regra: borderô 001522 (Itaú, 16/11/2026) — os lotes #63/#64
// deram HTTP 504, o financeiro fez o borderô no Protheus, e os 52 títulos
// registrados ficaram fora do disparo.
//
// Fonte ÚNICA usada por:
//   - POST /financeiro/boleto-adotar-se1  (botão manual)
//   - POST /financeiro/boleto-importar-retorno  (auto, após import REAL ok)

const PortadorCessao = require('./portadorCessao');

const trim = (v) => String(v || '').trim();
const N = (v) => Number(v || 0);

const BANCO_NOMES = {
  '341': 'Itaú', '033': 'Santander', '237': 'Bradesco',
  '001': 'Banco do Brasil', '104': 'Caixa', '748': 'Sicredi', '756': 'Sicoob',
  '310': 'Vortx'
};

const chaveTitulo = (r) =>
  `${trim(r.prefixo)}|${trim(r.numero)}|${trim(r.parcela)}|${trim(r.cliente_cod)}|${trim(r.cliente_loja)}`;

// Ocorrências da SE1 que dizem "o banco registrou" (as mesmas que o
// boletoSincronizar classifica como entrada confirmada).
const OCORRENCIAS_REGISTRO = ['02', '21'];
const STATUS_LOTE_SEM_BORDERO = ['ERRO_PROTHEUS', 'CANCELADO'];

// Retorna { ok, adotados, lotes_criados, lotes, mensagem }.
async function adotarSe1({ Pg, Protheus, user, filtroBanco }) {
  const { seRows, novos } = await elegiveisParaAdotar({ Pg, Protheus, filtroBanco });

  if (!seRows.length) {
    return { ok: true, adotados: 0, lotes_criados: 0, lotes: [], mensagem: 'Nenhum título elegível na SE1.' };
  }
  if (!novos.length) {
    return { ok: true, adotados: 0, lotes_criados: 0, lotes: [],
      mensagem: `${seRows.length} título(s) REGISTRADO(s) na SE1 já estão em lotes da intranet.` };
  }

  return criarLotesRetroativos({
    Pg, Protheus, user, titulos: novos,
    rotulo: 'adotado SE1',
    ocorrenciaDesc: 'Entrada confirmada (adotado da SE1)',
    observacao: `Lote retroativo criado por "adotar-SE1" em ${new Date().toISOString()}. Remessa original feita fora da intranet (Protheus direto ou borderô externo).`
  });
}

// Só leitura: os títulos registrados na SE1 (seRows) e, deles, os que nenhum
// lote da intranet cobre (novos). Separado do adotarSe1 para dar para conferir
// em produção o que seria adotado sem gravar nada.
async function elegiveisParaAdotar({ Pg, Protheus, filtroBanco }) {
  filtroBanco = trim(filtroBanco);

  // 1) SE1 — todos os títulos elegíveis
  const params = {};
  OCORRENCIAS_REGISTRO.forEach((c, i) => { params[`oc${i}`] = c; });
  const conds = [
    `se1.D_E_L_E_T_ <> '*'`,
    `se1.E1_FILIAL = '01'`,
    `RTRIM(se1.E1_OCORREN) IN (${OCORRENCIAS_REGISTRO.map((_, i) => `@oc${i}`).join(', ')})`,
    `RTRIM(se1.E1_NUMBCO) <> ''`,
    `RTRIM(se1.E1_STATUS) = 'A'`,
    `se1.E1_VALOR > 0`
  ];
  if (filtroBanco) { params.banco = filtroBanco; conds.push(`RTRIM(se1.E1_PORTADO) = @banco`); }
  // Portador de CESSÃO fica fora: o nosso número que vale é o que o FUNDO
  // registrou no banco e ele só existe no .RET (no BFC o E1_NUMBCO tem outra
  // faixa, gerada pelo Protheus). Esses entram pelo boleto-adotar-retorno.
  PortadorCessao.codigos().forEach((c, i) => { params[`ces${i}`] = c; });
  if (PortadorCessao.codigos().length) {
    conds.push(`RTRIM(se1.E1_PORTADO) NOT IN (${PortadorCessao.codigos().map((_, i) => `@ces${i}`).join(',')})`);
  }

  const seRows = await Protheus.connectAndQuery(`
    SELECT RTRIM(se1.E1_PREFIXO) prefixo, RTRIM(se1.E1_NUM) numero,
           RTRIM(se1.E1_PARCELA) parcela, RTRIM(se1.E1_TIPO) tipo,
           RTRIM(se1.E1_CLIENTE) cliente_cod, RTRIM(se1.E1_LOJA) cliente_loja,
           RTRIM(se1.E1_NUMBCO) numbco,
           RTRIM(se1.E1_PORTADO) portador,
           RTRIM(se1.E1_AGEDEP) agencia, RTRIM(se1.E1_CONTA) conta,
           RTRIM(se1.E1_NUMBOR) bordero,
           se1.E1_VALOR valor, se1.E1_VENCREA vencimento
      FROM SE1010 se1 WITH (NOLOCK)
     WHERE ${conds.join(' AND ')}`, params);

  if (!seRows.length) return { seRows, novos: [] };

  // 2) Cruza com os lotes da intranet: fica de fora o que um lote vivo já cobre
  const existentes = await Pg.connectAndQuery(`
    SELECT COALESCE(t.prefixo, '') AS prefixo, t.numero,
           COALESCE(t.parcela, '') AS parcela, t.cliente_cod, t.cliente_loja,
           l.status AS lote_status, r.status_banco
      FROM tab_boleto_envio_lote_titulo t
      JOIN tab_boleto_envio_lote l ON l.id = t.id_lote
      LEFT JOIN tab_boleto_envio_lote_retorno r
        ON r.id_lote = t.id_lote
       AND COALESCE(r.prefixo, '') = COALESCE(t.prefixo, '') AND r.numero = t.numero
       AND COALESCE(r.parcela, '') = COALESCE(t.parcela, '')
       AND r.cliente_cod = t.cliente_cod AND r.cliente_loja = t.cliente_loja`);
  const cobertos = new Set(existentes
    .filter(e => !STATUS_LOTE_SEM_BORDERO.includes(trim(e.lote_status)) && trim(e.status_banco) !== 'TRANSFERIDO')
    .map(chaveTitulo));

  const novos = seRows.filter(r => !cobertos.has(chaveTitulo(r)));
  return { seRows, novos };
}

/**
 * Cria 1 lote RETORNADO por carteira (portador+agência+conta) com os títulos
 * dados, já REGISTRADOS e com o nosso número informado. Quem chama decide de
 * onde vem o nosso número: a SE1 (adotarSe1) ou o .RET (adotar-retorno, nos
 * portadores de cessão, onde o número do fundo difere do E1_NUMBCO).
 *
 * titulos: [{ prefixo, numero, parcela, tipo, cliente_cod, cliente_loja,
 *             numbco, portador, agencia, conta, bordero, valor, vencimento }]
 */
async function criarLotesRetroativos({ Pg, Protheus, user, titulos: novos, rotulo, ocorrenciaDesc, observacao }) {
  // 3) Nomes dos clientes em batch (SA1) — snapshot no lote_titulo
  const chavesClientes = [...new Set(novos.map(r => `${trim(r.cliente_cod)}|${trim(r.cliente_loja)}`))];
  const clienteNomes = new Map();
  if (chavesClientes.length) {
    const ors = chavesClientes.map((_, i) => `(sa1.A1_COD = @c${i} AND sa1.A1_LOJA = @l${i})`).join(' OR ');
    const p = {};
    chavesClientes.forEach((k, i) => { const [c, l] = k.split('|'); p[`c${i}`] = c; p[`l${i}`] = l; });
    try {
      const sa1 = await Protheus.connectAndQuery(`
        SELECT RTRIM(sa1.A1_COD) cod, RTRIM(sa1.A1_LOJA) loja, RTRIM(sa1.A1_NOME) nome
          FROM SA1010 sa1 WITH (NOLOCK)
         WHERE sa1.D_E_L_E_T_ <> '*' AND (${ors})`, p);
      sa1.forEach(s => clienteNomes.set(`${trim(s.cod)}|${trim(s.loja)}`, trim(s.nome)));
    } catch (e) {
      console.warn('boletoAdotar.adotarSe1: SA1 nomes err:', e.message);
    }
  }

  // 4) Agrupa por carteira (banco+ag+cc) — 1 lote por carteira
  const porCarteira = new Map();
  novos.forEach(r => {
    const k = `${trim(r.portador)}|${trim(r.agencia)}|${trim(r.conta)}`;
    if (!porCarteira.has(k)) porCarteira.set(k, []);
    porCarteira.get(k).push(r);
  });

  let totalAdotados = 0;
  const lotesCriados = [];

  for (const [carteiraKey, titulos] of porCarteira.entries()) {
    const [bancoCod, agencia, conta] = carteiraKey.split('|');
    const valorTotal = titulos.reduce((s, t) => s + N(t.valor), 0);
    const cessao = PortadorCessao.get(bancoCod);
    const nomeBanco = cessao
      ? `${cessao.nome} · cessão (${rotulo})`
      : `${BANCO_NOMES[bancoCod] || bancoCod} · ag ${agencia} · cc ${conta} (${rotulo})`;

    const loteRows = await Pg.connectAndQuery(`
      INSERT INTO tab_boleto_envio_lote
        (id_user, usuario_nome, banco_cod, banco_nome, banco_agencia, banco_conta,
         qt_titulos, valor_total, status, observacao,
         qt_processados, qt_rejeitados, qt_registrados, qt_liquidados,
         qt_rejeitados_banco, qt_pendentes_banco, enviado_em, sincronizado_em)
      VALUES (@uid, @uname, @bcod, @bnom, @ag, @cc,
              @qt, @vt, 'RETORNADO', @obs,
              @qt, 0, @qt, 0, 0, 0, NOW(), NOW())
      RETURNING id`,
      {
        uid: user?.ID || null, uname: trim(user?.NOME) || 'sistema',
        bcod: bancoCod, bnom: nomeBanco, ag: agencia, cc: conta,
        qt: titulos.length, vt: valorTotal,
        obs: observacao
      });
    const idLote = loteRows[0].id;

    for (const t of titulos) {
      const cliKey = `${trim(t.cliente_cod)}|${trim(t.cliente_loja)}`;
      await Pg.connectAndQuery(`
        INSERT INTO tab_boleto_envio_lote_titulo
          (id_lote, prefixo, numero, parcela, tipo, cliente_cod, cliente_loja, cliente_nome, valor, saldo, vencimento)
        VALUES (@id, @pre, @num, @par, @tipo, @cli, @loja, @nome, @val, @val, @venc)
        ON CONFLICT DO NOTHING`,
        {
          id: idLote, pre: trim(t.prefixo) || null, num: trim(t.numero), par: trim(t.parcela) || null,
          tipo: trim(t.tipo), cli: trim(t.cliente_cod), loja: trim(t.cliente_loja),
          nome: clienteNomes.get(cliKey) || '', val: N(t.valor), venc: trim(t.vencimento)
        });

      await Pg.connectAndQuery(`
        INSERT INTO tab_boleto_envio_lote_retorno
          (id_lote, prefixo, numero, parcela, cliente_cod, cliente_loja,
           status_banco, ocorrencia_cod, ocorrencia_desc, nosso_numero, bordero_protheus,
           valor_liquidado, data_liquidacao, data_ocorrencia, vencimento_banco)
        VALUES (@id, @pre, @num, @par, @cli, @loja,
                'REGISTRADO', '02', @odesc,
                @nn, @bord, 0, NULL, NULLIF(@doc, ''), NULLIF(@venc, ''))
        ON CONFLICT DO NOTHING`,
        {
          id: idLote, pre: trim(t.prefixo), num: trim(t.numero), par: trim(t.parcela),
          cli: trim(t.cliente_cod), loja: trim(t.cliente_loja),
          nn: trim(t.numbco), bord: trim(t.bordero), odesc: ocorrenciaDesc,
          doc: trim(t.data_ocorrencia),         // .RET (adotar-retorno); vazio no adotar-SE1
          venc: trim(t.vencimento_banco)        // idem: vencimento registrado no banco (cessao)
        });
    }

    totalAdotados += titulos.length;
    lotesCriados.push({ id: idLote, banco: bancoCod, agencia, conta, qtd: titulos.length, valor: valorTotal });
  }

  return {
    ok: true,
    adotados: totalAdotados,
    lotes_criados: lotesCriados.length,
    lotes: lotesCriados,
    mensagem: `${totalAdotados} título(s) adotado(s) em ${lotesCriados.length} lote(s).`
  };
}

/**
 * Em que lotes da intranet estes titulos ja estao (lote cancelado nao conta).
 * -> { 'pre|num|par|cli|loja': [{ id_lote, banco_cod, status_banco }] }
 */
async function lotesPorTitulo({ Pg, titulos }) {
  const nums = [...new Set((titulos || []).map((t) => trim(t.numero)))].filter(Boolean);
  const out = {};
  const LOTE = 1000;
  for (let i = 0; i < nums.length; i += LOTE) {
    const p = {};
    nums.slice(i, i + LOTE).forEach((n, k) => { p[`n${String(k).padStart(4, '0')}`] = n; });
    const linhas = await Pg.connectAndQuery(`
      SELECT t.prefixo, t.numero, t.parcela, t.cliente_cod, t.cliente_loja,
             t.id_lote, l.banco_cod, r.status_banco
        FROM tab_boleto_envio_lote_titulo t
        JOIN tab_boleto_envio_lote l ON l.id = t.id_lote
        LEFT JOIN tab_boleto_envio_lote_retorno r
          ON r.id_lote = t.id_lote
         AND COALESCE(r.prefixo, '') = COALESCE(t.prefixo, '') AND r.numero = t.numero
         AND COALESCE(r.parcela, '') = COALESCE(t.parcela, '')
         AND r.cliente_cod = t.cliente_cod AND r.cliente_loja = t.cliente_loja
       WHERE l.status <> 'CANCELADO'
         AND t.numero IN (${Object.keys(p).map((k) => `@${k}`).join(',')})`, p);
    for (const l of linhas) {
      const k = chaveTitulo(l);
      (out[k] = out[k] || []).push({ id_lote: l.id_lote, banco_cod: trim(l.banco_cod), status_banco: trim(l.status_banco) });
    }
  }
  return out;
}

module.exports = { lotesPorTitulo, adotarSe1, elegiveisParaAdotar, criarLotesRetroativos, BANCO_NOMES };
