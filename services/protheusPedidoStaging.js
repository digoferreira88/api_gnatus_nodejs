// services/protheusPedidoStaging.js — grava pedido na staging MURO.dbo.SZ6010 e lê
// de volta o número gerado pelo Protheus.
//
// ⚠️ ESCRITA NO PROTHEUS — a 4ª exceção à regra de só-leitura da intranet (as outras
// são reserva de estoque, carteira do borderô e previsão de entrega do PC). É uma
// tabela de STAGING, não um documento: quem cria o pedido de venda é a rotina ADVPL
// do lado do ERP. Ainda assim, gravar aqui DISPARA criação de pedido de verdade.
//
// O caminho é o mesmo do portal B2B antigo (app/admin/exporting.php), vivo desde
// 2023 com 11.006 pedidos. Contrato de 14 campos, um registro POR ITEM.
//
// A base MURO é separada da PROTHEUS, mas está no mesmo SQL Server — a conexão
// padrão da intranet alcança as duas por referência cross-database (testado).
//
// O que a rotina ADVPL do outro lado faz sozinha (medido cruzando SZ6010 × SC6010,
// não presumido):
//   - resolve o CLIENTE pelo CNPJ (Z6_CLICOD vem vazio na maioria dos registros);
//   - atribui a TES (531 no caso dominante, 530, 588/589 de SUFRAMA) — nós NUNCA
//     mandamos TES;
//   - cria pedido NORMAL (C5_TIPO='N'), nunca triangular;
//   - devolve o número do pedido em Z6_NUM.

const TABELA = 'MURO.dbo.SZ6010';

const trim = (v) => String(v == null ? '' : v).trim();
const soDig = (v) => String(v == null ? '' : v).replace(/\D/g, '');
const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };

// Z6_IDPORTAL é int (teto 2.147.483.647). O id de pedido do Shopify tem 13 dígitos e
// NÃO cabe — por isso a chave é o order_number (o #1001 que o cliente vê).
const LIMITE_INT = 2147483647;

// ⚠️ O Z6_IDPORTAL é COMPARTILHADO com o portal B2B antigo, que já usou a faixa
// 1.223 a 104.434 (11.010 pedidos). Os números de pedido do Shopify começam em 1001
// e crescem de 1 em 1 — ou seja, colidiriam com o portal já no #1223.
//
// Colisão aqui é silenciosa e grave: o teste de idempotência veria as linhas antigas
// do portal, concluiria "já enviado" e o pedido do cliente nunca chegaria ao ERP sem
// ninguém perceber. Além disso, um id abaixo da marca d'água do portal provavelmente
// nem é lido pela rotina ADVPL.
//
// Por isso deslocamos para uma faixa que o portal nunca usou e nunca vai alcançar.
// 500.000 + número do pedido: fica acima do máximo do portal, cabe folgado no int
// (teto 2.147.483.647) e identifica a origem só de olhar.
//
// A faixa comporta 200.000 pedidos: de 700.000 em diante é do CIOSP, e 800.000 em diante é da
// loja B2C, que não passa por aqui (vai pelo PedidoVenda/incluir, shopifyPedidoVenda.js).
// Número maior que isso é recusado.
const OFFSET = { b2b: 500000 };
const TETO_NUMERO = 200000;
const OFFSET_SHOPIFY = OFFSET.b2b;
const idStaging = (orderNumber, loja = 'b2b') => OFFSET[loja] + Number(orderNumber || 0);
function numeroDoPedido(id) {
  const n = Number(id || 0);
  for (const [loja, base] of Object.entries(OFFSET)) {
    if (n > base && n < base + TETO_NUMERO) return { loja, numero: n - base };
  }
  return null;
}

// ⚠️ Documento zerado NÃO é "ausente": a SA1 tem 8.699 clientes com CGC vazio, 10 com
// '00000000000' e 1 com '00000000000000'. Um CNPJ de zeros casa com um cliente REAL
// (testado: resolveu para um cadastro de verdade). Pedido com documento inválido iria
// para o cliente errado, em silêncio. Conferir dígito verificador é barato e fecha a porta.
function digitosValidos(d) {
  if (/^(\d)\1+$/.test(d)) return false;           // todos iguais (inclui só zeros)
  if (d.length === 11) {                            // CPF
    const calc = (ate) => {
      let s = 0;
      for (let i = 0; i < ate; i++) s += Number(d[i]) * (ate + 1 - i);
      const r = (s * 10) % 11;
      return r === 10 ? 0 : r;
    };
    return calc(9) === Number(d[9]) && calc(10) === Number(d[10]);
  }
  if (d.length === 14) {                            // CNPJ
    const calc = (ate) => {
      const pesos = ate === 12 ? [5,4,3,2,9,8,7,6,5,4,3,2] : [6,5,4,3,2,9,8,7,6,5,4,3,2];
      let s = 0;
      for (let i = 0; i < ate; i++) s += Number(d[i]) * pesos[i];
      const r = s % 11;
      return r < 2 ? 0 : 11 - r;
    };
    return calc(12) === Number(d[12]) && calc(13) === Number(d[13]);
  }
  return false;
}

function validarItem(it, i) {
  const erros = [];
  if (!trim(it.produto)) erros.push(`item ${i + 1}: produto vazio`);
  if (trim(it.produto).length > 15) erros.push(`item ${i + 1}: produto "${it.produto}" passa de 15 caracteres`);
  if (!(num(it.quantidade) > 0)) erros.push(`item ${i + 1}: quantidade inválida`);
  if (!(num(it.preco) > 0)) erros.push(`item ${i + 1}: preço inválido`);
  return erros;
}

// Confere o pedido inteiro ANTES de escrever qualquer linha. A staging não tem
// transação com a rotina do ERP: meio pedido gravado vira meio pedido no Protheus.
function validar(pedido) {
  const erros = [];
  const id = num(pedido.orderNumber);
  const loja = pedido.loja || 'b2b';
  if (!OFFSET[loja]) erros.push(`loja desconhecida: ${loja}`);
  if (!Number.isInteger(id) || id <= 0) erros.push('orderNumber precisa ser inteiro positivo');
  else if (id >= TETO_NUMERO) erros.push(`número do pedido ${id} fora da faixa da loja (máximo ${TETO_NUMERO - 1})`);
  else if (OFFSET[loja] && idStaging(id, loja) > LIMITE_INT) erros.push(`orderNumber ${id} deslocado não cabe no Z6_IDPORTAL (int)`);

  const cnpj = soDig(pedido.cnpj);
  if (!cnpj) erros.push('CNPJ ausente — é por ele que o ERP resolve o cliente');
  else if (cnpj.length !== 14 && cnpj.length !== 11) erros.push(`CNPJ/CPF com ${cnpj.length} dígitos`);
  else if (!digitosValidos(cnpj)) erros.push(`CNPJ/CPF ${cnpj} inválido (dígito verificador) — documento zerado casa com cliente real na SA1`);

  if (trim(pedido.condPag).length > 3) erros.push('condPag passa de 3 caracteres (Z6_COND)');
  if (trim(pedido.formaPag).length > 1) erros.push('formaPag passa de 1 caractere (Z6_FORMAPG)');
  if (trim(pedido.tabelaPreco).length > 10) erros.push('tabelaPreco passa de 10 caracteres');
  if (trim(pedido.transportadora).length > 6) erros.push('transportadora passa de 6 caracteres');

  const itens = pedido.itens || [];
  if (!itens.length) erros.push('pedido sem itens');
  itens.forEach((it, i) => erros.push(...validarItem(it, i)));

  return erros;
}

// Já existe alguma linha deste pedido na staging? (idempotência — nunca gravar 2x)
async function jaEnviado(Protheus, orderNumber, loja = 'b2b') {
  const r = await Protheus.connectAndQuery(
    `SELECT COUNT(*) n, MAX(RTRIM(ISNULL(Z6_NUM,''))) pedido
       FROM ${TABELA} WHERE Z6_IDPORTAL = @id`, { id: idStaging(orderNumber, loja) });
  return { linhas: Number(r[0]?.n || 0), pedidoErp: trim(r[0]?.pedido) };
}

// Todas as linhas num comando só, e só se não houver nenhuma linha deste pedido.
//   - Um INSERT por item deixaria o pedido pela metade se a conexão caísse no meio, e a
//     rotina do ERP, que lê a tabela a qualquer momento, criaria o pedido incompleto.
//   - O services/protheus.js repete o comando sozinho quando a conexão cai, mesmo que ele
//     já tenha valido no servidor: o NOT EXISTS com trava impede a gravação em dobro.
function comandoDeGravacao(pedido) {
  const params = {
    cnpj: soDig(pedido.cnpj),
    id: idStaging(pedido.orderNumber, pedido.loja || 'b2b'),
    cond: trim(pedido.condPag),
    forma: trim(pedido.formaPag),
    tabela: trim(pedido.tabelaPreco),
    transp: trim(pedido.transportadora),
    clicod: trim(pedido.clienteErp),
    // O portal manda o frete em TODAS as linhas do pedido (não rateado).
    frete: num(pedido.frete)
  };
  const linhas = pedido.itens.map((it, i) => {
    params[`produto${i}`] = trim(it.produto);
    params[`qtd${i}`] = num(it.quantidade);
    params[`preco${i}`] = num(it.preco);
    return `(@produto${i}, @qtd${i}, @preco${i})`;
  });
  const sql =
    `INSERT INTO ${TABELA}
       (Z6_PRODUTO, Z6_QTDVEN, Z6_PRCVEN, Z6_VALOR, Z6_NUM, Z6_CNPJ, Z6_IDPORTAL,
        Z6_ESTATUS, Z6_COND, Z6_FORMAPG, Z6_TABELA, Z6_TRANSP, Z6_CLICOD, Z6_FRETE)
     SELECT v.produto, v.qtd, v.preco, 0, '', @cnpj, @id,
            '', @cond, @forma, @tabela, @transp, @clicod, @frete
       FROM (VALUES ${linhas.join(', ')}) v (produto, qtd, preco)
      WHERE NOT EXISTS (SELECT 1 FROM ${TABELA} WITH (UPDLOCK, HOLDLOCK) WHERE Z6_IDPORTAL = @id)`;
  return { sql, params };
}

// Grava o pedido (uma linha por item, como o portal faz) e confere que ficou inteiro.
async function enviar(Protheus, pedido) {
  const erros = validar(pedido);
  if (erros.length) throw new Error(`pedido ${pedido.orderNumber} inválido: ${erros.join('; ')}`);

  const loja = pedido.loja || 'b2b';
  const esperadas = pedido.itens.length;
  const conferir = (achadas) => {
    if (achadas !== esperadas) {
      throw new Error(`a staging tem ${achadas} linha(s) do pedido ${pedido.orderNumber} e o pedido tem ${esperadas}: ` +
        `conferir a SZ6010 (Z6_IDPORTAL ${idStaging(pedido.orderNumber, loja)}) antes de mandar de novo`);
    }
  };

  const antes = await jaEnviado(Protheus, pedido.orderNumber, loja);
  if (antes.linhas > 0) {
    conferir(antes.linhas);
    return { jaExistia: true, linhas: antes.linhas, pedidoErp: antes.pedidoErp };
  }

  const { sql, params } = comandoDeGravacao(pedido);
  await Protheus.connectAndQuery(sql, params);
  const depois = await jaEnviado(Protheus, pedido.orderNumber, loja);
  conferir(depois.linhas);
  return { jaExistia: false, linhas: depois.linhas };
}

// Lê o número que a rotina do Protheus devolveu. Vazio = ainda não processou.
async function lerRetorno(Protheus, orderNumber, loja = 'b2b') {
  const r = await Protheus.connectAndQuery(
    `SELECT COUNT(*) linhas,
            SUM(CASE WHEN RTRIM(ISNULL(Z6_NUM,'')) <> '' THEN 1 ELSE 0 END) com_numero,
            MAX(RTRIM(ISNULL(Z6_NUM,''))) pedido
       FROM ${TABELA} WHERE Z6_IDPORTAL = @id`, { id: idStaging(orderNumber, loja) });
  const linhas = Number(r[0]?.linhas || 0);
  const comNumero = Number(r[0]?.com_numero || 0);
  return {
    linhas,
    comNumero,
    completo: linhas > 0 && comNumero === linhas,
    parcial: comNumero > 0 && comNumero < linhas,
    pedidoErp: trim(r[0]?.pedido)
  };
}

// O cliente existe na SA1? O ERP resolve pelo CNPJ, então conferimos antes de gravar
// — erro aqui vira pedido travado em silêncio, que é o pior modo de falha.
async function resolverCliente(Protheus, cnpj) {
  const d = soDig(cnpj);
  if (!d) return { achou: false, motivo: 'CNPJ vazio' };
  if (!digitosValidos(d)) return { achou: false, motivo: `documento ${d} inválido — não resolvo cliente com ele` };
  const r = await Protheus.connectAndQuery(
    `SELECT TOP 5 RTRIM(A1_COD) cod, RTRIM(A1_LOJA) loja, RTRIM(A1_NOME) nome,
            RTRIM(ISNULL(A1_MSBLQL,'')) bloqueado, RTRIM(ISNULL(A1_EST,'')) uf,
            RTRIM(ISNULL(A1_CEP,'')) cep, RTRIM(ISNULL(A1_CONTRIB,'')) contrib,
            RTRIM(ISNULL(A1_SUFRAMA,'')) suframa
       FROM SA1010 WITH (NOLOCK)
      WHERE D_E_L_E_T_ <> '*' AND REPLACE(REPLACE(REPLACE(RTRIM(A1_CGC),'.',''),'/',''),'-','') = @cnpj
      ORDER BY A1_LOJA`, { cnpj: d });
  if (!r.length) return { achou: false, motivo: `nenhum cliente na SA1 com o CNPJ ${d}` };
  const c = r[0];
  return {
    achou: true,
    codigo: trim(c.cod),
    loja: trim(c.loja),
    nome: trim(c.nome),
    uf: trim(c.uf),
    cep: soDig(c.cep),
    contribuinte: trim(c.contrib) === '1',
    suframa: trim(c.suframa),
    bloqueado: trim(c.bloqueado) === '1',
    lojas: r.length
  };
}

// Os códigos existem na SB1 e estão liberados? A rotina ADVPL não avisa quando um item
// não vira pedido (é o caso "parcial" da conciliação). SKU composto da B2C
// ("005519-BOMBA") cai aqui como inexistente. `dados` é o que decide a TES (shopifyTes.js).
async function conferirProdutos(Protheus, codigos) {
  const unicos = [...new Set((codigos || []).map(trim).filter(Boolean))];
  const achados = new Map();
  for (let i = 0; i < unicos.length; i += 100) {
    const lote = unicos.slice(i, i + 100);
    const params = {};
    lote.forEach((c, j) => { params[`c${j}`] = c; });
    const r = await Protheus.connectAndQuery(
      `SELECT RTRIM(B1_COD) cod, RTRIM(ISNULL(B1_MSBLQL,'')) bloq, RTRIM(B1_DESC) descricao,
              RTRIM(B1_TIPO) tipo, B1_IPI ipi, RTRIM(B1_ORIGEM) origem
         FROM SB1010 WITH (NOLOCK)
        WHERE D_E_L_E_T_ <> '*' AND B1_COD IN (${lote.map((_, j) => `@c${j}`).join(',')})`, params);
    for (const l of r) achados.set(trim(l.cod), l);
  }
  return {
    faltando: unicos.filter((c) => !achados.has(c)),
    bloqueados: unicos.filter((c) => trim(achados.get(c)?.bloq) === '1'),
    dados: Object.fromEntries([...achados].map(([codigo, l]) => [codigo, {
      codigo, descricao: trim(l.descricao), tipo: trim(l.tipo), ipi: num(l.ipi), origem: trim(l.origem)
    }]))
  };
}

module.exports = { comandoDeGravacao, conferirProdutos, OFFSET, TETO_NUMERO, OFFSET_SHOPIFY, enviar, lerRetorno, jaEnviado, resolverCliente, validar, digitosValidos, idStaging, numeroDoPedido, TABELA };
