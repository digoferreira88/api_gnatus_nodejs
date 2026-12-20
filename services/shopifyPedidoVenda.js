// services/shopifyPedidoVenda.js — pedido da loja B2C indo para o Protheus pelo REST do
// Diego, PedidoVenda/incluir (PV001), o mesmo do CIOSP: numa transação só ele cadastra o
// cliente, se faltar, e inclui o pedido com a TES de cada item.
//
// Por que não a SZ6010, como na B2B (handoff do Diego, 18/12/2026): a rotina dela é uma tela
// em que alguém clica em "Gerar", para o lote inteiro quando um cliente não existe e põe
// sempre TES 530 ou 531.
//
// ESCRITA NO ERP. Não duplica: id_externo (C5_IDPORTA) = 800.000 + número do pedido, e um
// reenvio recebe JA_EXISTIA com o mesmo número. A leitura da resposta e a conferência do
// número são as do CIOSP.

const Rest = require('./protheusPedidoVenda');
const Envio = require('./ciospProtheusEnvio');
const Cliente = require('./ciospFluxo');
const { digitosValidos } = require('./protheusPedidoStaging');

const trim = (v) => String(v == null ? '' : v).trim();
const soDig = (v) => String(v == null ? '' : v).replace(/\D/g, '');
const n2 = (v) => Math.round((Number(v) + Number.EPSILON) * 100) / 100 || 0;

// C5_IDPORTA: portal antigo até 104.6xx, B2B 500.000+, CIOSP 700.000+. O Protheus trata id
// repetido como pedido já feito, então as faixas não podem se cruzar.
const FAIXA = 800000;
const TETO_NUMERO = 100000;
const MAX_ITENS = 99;                          // C6_ITEM tem 2 posições
const idExterno = (orderNumber) => FAIXA + Number(orderNumber || 0);

const CONFIG = [
  ['tipoGnatus', 'tipo do pedido', 'SHOPIFY_B2C_TIPO_GNATUS'],
  ['vendedor', 'vendedor', 'SHOPIFY_B2C_VENDEDOR'],
  ['transportadora', 'transportadora', 'SHOPIFY_B2C_TRANSPORTADORA']
];
// O que é igual em todo pedido da loja e quem define é o Comercial.
const configDaLoja = (env = process.env) => Object.fromEntries(CONFIG.map(([campo, , chave]) => [campo, trim(env[chave])]));

function validarItem(it, i) {
  const erros = [];
  const produto = trim(it.produto);
  if (!produto) erros.push(`item ${i + 1}: produto vazio`);
  if (produto.length > 15) erros.push(`item ${i + 1}: produto "${produto}" passa de 15 caracteres`);
  if (!Number.isInteger(Number(it.quantidade)) || !(Number(it.quantidade) > 0)) erros.push(`item ${i + 1}: quantidade inválida`);
  if (!(Number(it.preco) > 0)) erros.push(`item ${i + 1}: preço inválido`);
  return erros;
}

// Tamanho dos campos da SA1 (SX3, conferido em 19/12/2026).
const TAMANHO = [['nome', 'nome', 60], ['endereco', 'endereço', 80], ['bairro', 'bairro', 40],
  ['complemento', 'complemento', 50], ['email', 'e-mail', 150]];

// O documento tem de ser de quem compra: empresa com CPF é o CPF do contato.
function validarCliente(pedido) {
  const c = pedido.cliente || {};
  const cnpj = soDig(pedido.cnpj).length === 14;
  const novo = !trim(pedido.clienteErp);
  const erros = [];
  if (trim(c.pessoa) === 'J' && !cnpj) erros.push('compra de empresa com CPF: falta o CNPJ dela na loja');
  if (trim(c.pessoa) === 'F' && cnpj && novo) erros.push('CNPJ de cliente novo sem empresa cadastrada na loja');
  if (novo) {
    for (const [campo, rotulo, max] of TAMANHO) if (trim(c[campo]).length > max) erros.push(`${rotulo} do cliente passa de ${max} caracteres`);
  }
  return erros;
}

function validar(pedido) {
  const erros = [];
  const n = Number(pedido.orderNumber);
  if (!Number.isInteger(n) || n <= 0) erros.push('orderNumber precisa ser inteiro positivo');
  else if (n >= TETO_NUMERO) erros.push(`número do pedido ${n} fora da faixa da loja (máximo ${TETO_NUMERO - 1})`);

  if (!digitosValidos(soDig(pedido.cnpj))) erros.push(`CNPJ/CPF ${soDig(pedido.cnpj) || '(vazio)'} inválido`);
  else erros.push(...validarCliente(pedido));
  // A 000 põe 5% de desconto no cabeçalho do pedido (E4_ZPDESC): o Protheus cobraria menos
  // do que o cliente pagou.
  if (trim(pedido.condPag) === '000') erros.push('condição 000 dá 5% de desconto no Protheus: não usar na loja B2C');

  const falta = CONFIG.filter(([campo]) => !trim(pedido[campo]));
  if (falta.length) {
    erros.push(`falta definir para a loja B2C: ${falta.map((f) => f[1]).join(', ')} (${falta.map((f) => f[2]).join(', ')} no .env)`);
  }

  const itens = pedido.itens || [];
  if (!itens.length) erros.push('pedido sem itens');
  if (itens.length > MAX_ITENS) erros.push(`pedido com mais de ${MAX_ITENS} itens`);
  itens.forEach((it, i) => erros.push(...validarItem(it, i)));
  return erros;
}

// O JSON do contrato (spec 2026-11-13-ciosp-inserir-protheus-design.md, seção 5.1). Os dados
// do cliente só são usados quando o documento não existe na SA1.
function montarCorpo(pedido, { simular = false } = {}) {
  const c = pedido.cliente || {};
  const fixo = { ddd: trim(c.ddd), numero: trim(c.telefone) };
  const cel = { ddd: trim(c.ddd_celular), numero: trim(c.celular) };
  const telefone = fixo.numero ? fixo : cel;
  const celular = cel.numero ? cel : fixo;
  const pj = soDig(pedido.cnpj).length === 14;
  return {
    filial: '01',
    simular: !!simular,
    id_externo: idExterno(pedido.orderNumber),
    origem: 'SHOPIFY_B2C',
    usuario: 'intranet',
    cliente: {
      cgc: soDig(pedido.cnpj),
      codigo: trim(pedido.clienteErp),
      loja: trim(pedido.clienteLoja),
      pessoa: pj ? 'J' : 'F',
      nome: Envio.semAcento(c.nome),
      nome_reduzido: Envio.nomeReduzido(c.nome_reduzido || c.nome),
      genero: pj ? 'E' : trim(c.genero),
      data_nascimento: trim(c.data_nascimento),
      rg: '',                                  // dispensado na loja B2C (Diego, 18/12/2026)
      ie: soDig(c.ie),
      email: trim(c.email),
      ddd: telefone.ddd, telefone: telefone.numero,
      ddd_celular: celular.ddd, celular: celular.numero,
      cep: soDig(c.cep),
      endereco: Envio.semAcento(c.endereco),
      complemento: Envio.semAcento(c.complemento),
      bairro: Envio.semAcento(c.bairro),
      cod_mun: trim(c.cod_mun),
      municipio: Envio.semAcento(c.municipio),
      uf: trim(c.uf).toUpperCase(),
      suframa: trim(c.suframa),
      cro: trim(c.cro),
      cro_uf: trim(c.cro_uf)
    },
    pedido: {
      tipo_gnatus: trim(pedido.tipoGnatus),
      vendedor: trim(pedido.vendedor),
      condicao: trim(pedido.condPag),
      forma_pagto: trim(pedido.formaPag),
      cartao_autenticacao: '',
      transportadora: trim(pedido.transportadora),
      tipo_frete: 'C',
      frete: n2(pedido.frete),
      despesa: 0,
      fat_parcial: 'N',
      mensagem_nota: `Loja B2C - pedido ${pedido.orderNumber}`,
      itens: pedido.itens.map((it, i) => ({
        item: String(i + 1).padStart(2, '0'),
        produto: trim(it.produto),
        quantidade: Number(it.quantidade),
        preco: n2(it.preco),
        tes: trim(it.tes)
      }))
    }
  };
}

// Todas as recusas, não só a primeira: quem corrige precisa ver tudo de uma vez.
const descreverInconsistencias = (lista) => (lista || [])
  .map((i) => [[i.item && `item ${i.item}`, i.campo].filter(Boolean).join(' '), i.mensagem].filter(Boolean).join(': '))
  .filter(Boolean).join('; ');

// Por que não dá para saber se o pedido nasceu. O 500 do PV001 traz a causa no corpo, e
// também sai quando uma simulação deixa registro gravado: sem ela não há o que corrigir.
function causaIncerta(resp, http, r) {
  if (!http) return 'sem resposta do Protheus';
  const c = resp.corpo || {};
  const texto = descreverInconsistencias(r.inconsistencias) || trim(c.mensagem || c.message || c.errorMessage);
  return `resposta inesperada do Protheus (HTTP ${http}${texto ? `: ${texto}` : ''})`;
}

const deOutro = (numero) => `o pedido ${numero} do Protheus é de outro CPF/CNPJ: conferir lá antes de mandar de novo`;

// resultado: criado | ja_existia | recusado | sem_licenca | incerto (pode ter criado).
// semServico: o problema é do serviço, não deste pedido — não adianta tentar os outros agora.
// causa: só no incerto, o que se sabe do motivo.
async function enviar({ Protheus }, pedido, { simular = false } = {}) {
  const erros = validar(pedido);
  pedido.itens?.forEach((it, i) => { if (!trim(it.tes)) erros.push(`item ${i + 1}: sem TES`); });
  if (!trim(pedido.condPag) || !trim(pedido.formaPag)) erros.push('sem condição ou forma de pagamento');
  if (erros.length) throw new Error(`pedido ${pedido.orderNumber} inválido: ${erros.join('; ')}`);

  const resp = await Rest.incluirPedido(montarCorpo(pedido, { simular }));
  const http = Number(resp.http) || 0;
  const lido = Envio.interpretarResposta({ ...resp, simular });
  const r = { ...lido, semServico: !!resp.erro || [401, 403, 404, 503].includes(http) || http >= 500 };
  if (http === 404) r.mensagem = 'o serviço PedidoVenda/incluir não existe no Protheus configurado (404)';
  else if (r.resultado === 'recusado') r.mensagem = descreverInconsistencias(r.inconsistencias) || r.mensagem;
  else if (r.resultado === 'incerto') r.causa = causaIncerta(resp, http, r);

  if (simular || !r.pedido || !['criado', 'ja_existia'].includes(r.resultado)) return r;
  const conferido = await Cliente.conferirNumeroProtheus({ services: { Protheus } }, r.pedido, pedido.cnpj);
  return conferido === 'divergente' ? { ...r, resultado: 'recusado', mensagem: deOutro(r.pedido) } : r;
}

// Soma dos itens gravados (C6_ZPRCVEN, com IPI), o mesmo `total` da resposta do REST. null =
// nenhum item. READPAST, e não NOLOCK: linha de uma transação ainda aberta fica de fora.
async function totalNoProtheus(Protheus, numero) {
  const r = await Protheus.connectAndQuery(
    `SELECT SUM(C6_ZPRCVEN * C6_QTDVEN) total FROM SC6010 WITH (READPAST)
      WHERE C6_FILIAL = '01' AND C6_NUM = @numero AND D_E_L_E_T_ <> '*'`, { numero });
  return r[0]?.total == null ? null : n2(r[0].total);
}

// O Protheus já tem o pedido? Usado depois de um envio sem resposta. Devolve { pedido, total }
// ou null; não conseguir conferir é erro, nunca "não existe". A SC5 é lida com NOLOCK: sem
// itens gravados, o número pode ser de uma inclusão que ainda vai ser desfeita.
async function procurar({ Protheus }, orderNumber, cnpj) {
  const app = { services: { Protheus } };
  const r = await Cliente.pedidoNoProtheusPorId(app, idExterno(orderNumber));
  if (r.situacao === 'nao_existe') return null;
  const conferido = r.situacao === 'existe' ? await Cliente.conferirNumeroProtheus(app, r.numero, cnpj) : 'nao_conferido';
  if (conferido === 'ok') {
    const total = await totalNoProtheus(Protheus, r.numero);
    if (total == null) throw new Error(`o pedido ${r.numero} aparece no Protheus ainda sem itens: a intranet confere de novo na próxima rodada`);
    return { pedido: r.numero, total };
  }
  if (conferido === 'divergente') throw new Error(deOutro(r.numero));
  throw new Error('não deu para conferir no Protheus se o pedido já existe');
}

module.exports = { FAIXA, TETO_NUMERO, idExterno, configDaLoja, validar, montarCorpo, enviar, procurar };
