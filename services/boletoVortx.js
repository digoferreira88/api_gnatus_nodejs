// services/boletoVortx.js — banco 310 (Vortx DTVM, plataforma Grafeno): cobranca
// em garantia da DelMonte, a partir de 24/11/2026.
//
// O que e' diferente dos outros bancos:
//   - A Gnatus gera o nosso numero (E1_NUMBCO, 11 digitos, faixa do SEE 102) e
//     emite o boleto. Na ficha o BENEFICIARIO e' o fundo Del Monte e a Gnatus
//     vem como sacador/avalista, igual ao boleto que a propria Vortx emite
//     (decisao do usuario, 18/12/2026 — antes, 24/11, saia a Gnatus). A conta
//     e' a da Vortx (SA6 recno 171 "DEL MONTE").
//   - O Protheus NAO LE RETORNO do 310 (o layout da Vortx "Banco 310 - V1.1" so
//     tem remessa), logo nada marca o titulo como registrado (E1_OCORREN fica
//     vazio). O titulo entra no fluxo de boletos por um destes caminhos; ate la
//     nao sai PDF nem disparo:
//       a) arquivo da DelMonte (1031arqRetornoAbe.ret, desde 09/12/2026) — posicao
//          dos titulos EM ABERTO la', ocorrencia 00, SEM pagamentos. Libera so o
//          que consta no arquivo (POST /financeiro/boleto-310-importar-retorno);
//       b) confirmacao do borderô INTEIRO, sem conferir titulo a titulo
//          (POST /financeiro/boleto-310-confirmar).
//     Em 21/12/2026, 68 titulos dos borderôs 001526-001536 nao constavam no
//     arquivo (56 do 001534): por (b) eles teriam ido ao cliente sem registro.
//   - O campo livre leva a agencia em 4 posicoes SEM digito ("0001") e a conta
//     COM digito (A6_DVCTA = 4). Conferido em 18/12/2026 contra um boleto
//     emitido pela propria Vortx (PED/098595/03): a leitura antiga "0001-9 ->
//     0019" gerava linha diferente da registrada. Override por .env.
//
// Override por .env (sem deploy):
//   BANCO_310_AGENCIA / _AGENCIA_DV / _CONTA / _CONTA_DV / _CARTEIRA
//   BANCO_310_BORDEROS_TESTE=001523,...  (somados ao 001523 fixo)
//   BANCO_310_MULTA_PCT=2 / BANCO_310_JUROS_MES=2.03  (as regras da remessa)
//
// Respostas do Diego (handoff 25/11/2026 15:31), conferidas na remessa real
// CG24112026gnatusprod.rem (borderô 001524) e no layout VORTX310.REM:
//   - VENCIMENTO registrado = E1_VENCREA (posicoes 121-126), caindo no E1_VENCTO
//     so se o VENCREA estiver vazio. Os outros bancos da intranet usam o VENCTO;
//     aqui o registrado fica gravado na confirmacao do borderô
//     (`vencimento_banco`), como no Acreditar.
//   - MULTA e MORA vao na remessa, nao na SE1 (E1_MULTA/E1_VALJUR zerados):
//     066 = '2' + 067-070 = '0200' (2%) e 161-173 = saldo x 2,03% / 30 por dia.
//     A ficha tem de imprimir as duas.

const trim = (v) => String(v == null ? '' : v).trim();
const env = (k) => trim(process.env[k]);
const envNum = (k, padrao) => {
  const n = parseFloat(env(k).replace(',', '.'));
  return Number.isFinite(n) && n >= 0 ? n : padrao;
};
const soDig = (v) => trim(v).replace(/\D/g, '');
const semZeros = (v) => soDig(v).replace(/^0+(?=\d)/, '');

const BANCO = '310';

// Borderô 001523 (19/11/2026) = arquivo de TESTE. O fundo nao aceita operacao
// de teste, entao esses 4 titulos NAO estao registrados na Vortx e o boleto
// deles nunca pode ir a cliente (handoff do Diego, 24/11/2026).
const BORDEROS_TESTE_FIXOS = ['001523'];

// Como a Vortx imprime (docs/financeiro/Del Monte/NetFactorBoleto...pdf).
const BENEFICIARIO = {
  nome: 'DEL MONTE FUNDO DE INVESTIMENTO EM DIREITOS CREDITORIOS MULTISEGMENTOS',
  cnpj: '14605855000150'
};
const SACADOR = { nome: 'GNATUS PRODUTOS MEDICOS E ODONTOLOGICOS LTDA', cnpj: '09609356000100' };

function config() {
  return {
    banco: BANCO,
    nome: 'Vortx DTVM',
    nomeCurto: 'Vortx',
    agencia: env('BANCO_310_AGENCIA') || '0001',
    agenciaDv: env('BANCO_310_AGENCIA_DV'),          // vazio: a Vortx nao usa digito de agencia
    conta: env('BANCO_310_CONTA') || '11974615',
    contaDv: env('BANCO_310_CONTA_DV') || '4',
    carteira: env('BANCO_310_CARTEIRA') || '021',
    multaPct: envNum('BANCO_310_MULTA_PCT', 2),
    jurosMesPct: envNum('BANCO_310_JUROS_MES', 2.03)
  };
}

/** Vencimento que a remessa registrou na Vortx: E1_VENCREA, senao E1_VENCTO (YYYYMMDD). */
const vencimentoRegistrado = (t) => trim(t && t.vencimento) || trim(t && t.vencto);

const ehVortx = (banco) => trim(banco) === BANCO;

/**
 * Digitos da agencia/conta do 310 para o campo livre. So devolve quando a
 * agencia e a conta informadas sao as cadastradas — conta diferente = null,
 * porque o digito seria chute e a linha sairia invalida sem erro.
 */
function coordenadas({ agencia, conta } = {}) {
  const c = config();
  if (semZeros(agencia) !== semZeros(c.agencia) || semZeros(conta) !== semZeros(c.conta)) return null;
  return { agencia: c.agencia, agenciaDv: c.agenciaDv, conta: c.conta, contaDv: c.contaDv, carteira: c.carteira };
}

/**
 * Dados efetivos do boleto (mesmo formato do PortadorCessao.dadosBoleto), com o
 * layout da ficha como a Vortx emite: "Agencia / Cod. Beneficiario" =
 * "1 / 11974615-4" e carteira impressa 21 (a do nosso numero).
 */
function dadosBoleto({ agencia, conta } = {}) {
  const c = config();
  return {
    banco: BANCO,
    agencia: trim(agencia) || c.agencia,
    conta: trim(conta) || c.conta,
    carteira: c.carteira,
    // false de proposito, mesmo com o fundo como beneficiario: o flag quer dizer
    // "o nosso numero e' do fundo e so vem no .RET" (adocao, sincronizacao e
    // portal). No 310 o nosso numero e' o E1_NUMBCO gerado pelo Protheus.
    cessao: false,
    beneficiarioFinal: BENEFICIARIO,
    // Multa e mora que a remessa mandou a Vortx (ver cabecalho). Impressas na ficha.
    regrasCobranca: { estilo: 'vortx', multaPct: c.multaPct, jurosMesPct: c.jurosMesPct },
    pdf: {
      agenciaImpressa: String(Number(c.agencia)) + (c.agenciaDv ? `-${c.agenciaDv}` : ''),
      codigoBeneficiario: `${c.conta}-${c.contaDv}`,
      carteiraImpressa: String(Number(c.carteira)),
      beneficiarioSemEndereco: true,      // a ficha da Vortx nao traz endereco do fundo
      labelBeneficiarioFinal: 'Sacador/Avalista',
      sacador: SACADOR
    }
  };
}

function borderosTeste() {
  return new Set([...BORDEROS_TESTE_FIXOS, ...env('BANCO_310_BORDEROS_TESTE').split(',')]
    .map((s) => soDig(s).padStart(6, '0')).filter((s) => s !== '000000'));
}
const ehBorderoTeste = (b) => borderosTeste().has(soDig(b).padStart(6, '0'));

const chaveDe = (t) => [t.prefixo, t.numero, t.parcela, t.cliente_cod, t.cliente_loja].map(trim).join('|');
const tituloDe = (t) => [t.prefixo, t.numero, t.parcela].map(trim).filter(Boolean).join('/');

/**
 * Decide o que a confirmacao de um borderô 310 faria. Puro (sem banco).
 *
 * titulos: SE1 do borderô [{prefixo, numero, parcela, tipo, cliente_cod, cliente_loja,
 *          numbco, portador, agencia, conta, bordero, valor, saldo, status, vencimento}]
 * emLotes: { 'pre|num|par|cli|loja': [{ id_lote, banco_cod, status_banco }] }
 *
 * Um titulo fica de fora quando:
 *   TITULO_BAIXADO       ja nao esta aberto (status != 'A' ou saldo zero)
 *   SEM_NOSSO_NUMERO     E1_NUMBCO nao tem os 11 digitos do 310
 *   CONTA_DIVERGENTE     ag/conta do titulo nao e' a cadastrada (o DV seria chute)
 *   EM_LOTE_OUTRO_BANCO  ainda REGISTRADO num lote de outro banco: os dois
 *                        boletos seriam disparaveis. Sincronizar aquele lote
 *                        (vira TRANSFERIDO) e confirmar de novo.
 * Ja num lote 310 -> ja_confirmados (idempotente). Lote 310 de onde o titulo ja
 * saiu (TRANSFERIDO) nao segura: ele pode voltar em outro borderô.
 */
function planejarConfirmacao({ bordero, titulos, emLotes }) {
  const c = config();
  const out = { bordero: soDig(bordero).padStart(6, '0'), bordero_teste: ehBorderoTeste(bordero),
    a_confirmar: [], ja_confirmados: [], ignorados: [] };
  if (out.bordero_teste) {
    out.ignorados = (titulos || []).map((t) => ({ titulo: tituloDe(t), motivo: 'BORDERO_TESTE' }));
    return out;
  }
  for (const t of titulos || []) {
    const titulo = tituloDe(t);
    const lotes = (emLotes || {})[chaveDe(t)] || [];
    const vivos310 = lotes.filter((l) => trim(l.banco_cod) === BANCO && trim(l.status_banco) !== 'TRANSFERIDO');
    if (vivos310.length) {
      out.ja_confirmados.push({ titulo, lotes: vivos310.map((l) => l.id_lote) });
      continue;
    }
    if (trim(t.status) !== 'A' || !(Number(t.saldo) > 0)) { out.ignorados.push({ titulo, motivo: 'TITULO_BAIXADO' }); continue; }
    if (!/^\d{11}$/.test(trim(t.numbco))) { out.ignorados.push({ titulo, motivo: 'SEM_NOSSO_NUMERO', nosso_numero: trim(t.numbco) }); continue; }
    if (semZeros(t.agencia) !== semZeros(c.agencia) || semZeros(t.conta) !== semZeros(c.conta)) {
      out.ignorados.push({ titulo, motivo: 'CONTA_DIVERGENTE', agencia: trim(t.agencia), conta: trim(t.conta) });
      continue;
    }
    const ativo = lotes.find((l) => trim(l.status_banco) === 'REGISTRADO');
    if (ativo) { out.ignorados.push({ titulo, motivo: 'EM_LOTE_OUTRO_BANCO', lote: ativo.id_lote, banco: trim(ativo.banco_cod) }); continue; }
    out.a_confirmar.push(t);
  }
  return out;
}

// Ocorrencias do arquivo da DelMonte que valem como "registrado": 00 = titulo em
// aberto (a unica vista ate 21/12/2026) e 02 = entrada confirmada.
const OCORRENCIAS_REGISTRO = ['00', '02'];
const centavos = (v) => Math.round(Number(v || 0) * 100);
const ddmmaaParaIso = (s) => (/^\d{6}$/.test(trim(s)) ? `20${s.slice(4, 6)}${s.slice(2, 4)}${s.slice(0, 2)}` : '');

/**
 * Decide o que a importacao do arquivo da DelMonte faria. Puro (sem banco).
 *
 * detalhes: Cnab.parseDetalhesBradesco(arquivo)
 * titulos:  SE1 do portador 310 (mesmo formato do planejarConfirmacao)
 *
 * a_importar        consta no arquivo com nosso numero, valor e vencimento iguais
 *                   aos da SE1 e passa nas travas do planejarConfirmacao
 * ja_importados     ja esta num lote 310
 * ignorados         consta no arquivo mas nao pode entrar: motivos do
 *                   planejarConfirmacao + NOSSO_NUMERO_/VALOR_/VENCIMENTO_DIVERGENTE,
 *                   BAIXA_PARCIAL (o boleto sairia pelo valor cheio), SEM_BORDERO e
 *                   NAO_LOCALIZADO (saiu do banco 310 no Protheus, mas segue
 *                   registrado na DelMonte)
 * fora_do_arquivo   em borderô 310, em aberto, e a DelMonte nao listou
 */
function planejarRetorno({ detalhes, titulos, emLotes }) {
  const out = { a_importar: [], ja_importados: [], ignorados: [], fora_do_arquivo: [],
    sem_identificacao: { linhas: 0, valor: 0 }, outras_ocorrencias: {} };
  const chave = (x, tipo) => [x.prefixo, x.numero, x.parcela, tipo].map(trim).join('|');

  const registrados = new Map();      // chave -> linha do arquivo
  const outros = new Set();           // no arquivo, mas com ocorrencia que nao e' registro
  let semId = 0;
  for (const d of detalhes || []) {
    if (/^0*$/.test(trim(d.nossoNumero)) || !trim(d.numero)) { out.sem_identificacao.linhas++; semId += centavos(d.valor); continue; }
    const k = chave(d, d.especie);
    if (OCORRENCIAS_REGISTRO.includes(d.ocorrencia)) registrados.set(k, d);
    else { outros.add(k); out.outras_ocorrencias[d.ocorrencia] = (out.outras_ocorrencias[d.ocorrencia] || 0) + 1; }
  }
  out.sem_identificacao.valor = semId / 100;
  outros.forEach((k) => registrados.delete(k));

  const ignorar = (t, motivo, extra) => out.ignorados.push({ titulo: tituloDe(t), bordero: trim(t.bordero),
    cliente: trim(t.cliente_nome), valor: Number(t.valor || 0), motivo, ...extra });

  const naSe1 = new Set();
  const porBordero = new Map();
  for (const t of titulos || []) {
    const k = chave(t, t.tipo);
    naSe1.add(k);
    if (outros.has(k)) continue;
    const linha = registrados.get(k);
    if (!trim(t.bordero)) { if (linha) ignorar(t, 'SEM_BORDERO'); continue; }
    const g = porBordero.get(trim(t.bordero)) || { no: [], fora: [] };
    (linha ? g.no : g.fora).push(t);
    porBordero.set(trim(t.bordero), g);
  }

  for (const [bordero, g] of [...porBordero].sort((a, b) => a[0].localeCompare(b[0]))) {
    const no = planejarConfirmacao({ bordero, titulos: g.no, emLotes });
    const fora = planejarConfirmacao({ bordero, titulos: g.fora, emLotes });
    [...no.ja_confirmados, ...fora.ja_confirmados].forEach((x) => out.ja_importados.push({ ...x, bordero }));
    out.fora_do_arquivo.push(...fora.a_confirmar);
    const porTitulo = new Map(g.no.map((t) => [tituloDe(t), t]));
    no.ignorados.forEach(({ titulo, motivo, ...extra }) => ignorar(porTitulo.get(titulo), motivo, extra));
    for (const t of no.a_confirmar) {
      const d = registrados.get(chave(t, t.tipo));
      const venc = vencimentoRegistrado(t);
      const vencArquivo = ddmmaaParaIso(d.vencimento);
      if (trim(t.numbco) !== trim(d.nossoNumero)) ignorar(t, 'NOSSO_NUMERO_DIVERGENTE', { no_protheus: trim(t.numbco), no_arquivo: trim(d.nossoNumero) });
      else if (centavos(t.valor) !== centavos(d.valor)) ignorar(t, 'VALOR_DIVERGENTE', { no_protheus: Number(t.valor), no_arquivo: d.valor });
      else if (venc !== vencArquivo) ignorar(t, 'VENCIMENTO_DIVERGENTE', { no_protheus: venc, no_arquivo: vencArquivo });
      else if (centavos(t.saldo) !== centavos(t.valor)) ignorar(t, 'BAIXA_PARCIAL', { saldo: Number(t.saldo) });
      else out.a_importar.push({ ...t, vencimento_banco: venc });
    }
  }
  for (const [k, d] of registrados) if (!naSe1.has(k)) ignorar(d, 'NAO_LOCALIZADO');
  return out;
}

module.exports = { BANCO, config, ehVortx, coordenadas, dadosBoleto, vencimentoRegistrado, borderosTeste, ehBorderoTeste, planejarConfirmacao, planejarRetorno, ddmmaaParaIso, chaveDe, tituloDe };
