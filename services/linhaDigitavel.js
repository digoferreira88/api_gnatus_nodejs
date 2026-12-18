// Calcula a LINHA DIGITAVEL + CODIGO DE BARRAS de um boleto a partir dos
// dados base (NN, agencia, conta, cedente, carteira, valor, vencimento).
// Algoritmo Febraban padrao (Mod 10 / Mod 11 / fator de vencimento) com
// campo livre especifico por banco.
//
// Substitui o GET /Cobranca/boleto-linha do Diego — o calculo no AdvPL
// estava devolvendo NN deslocado e carteira errada (descoberto 2026-05-29
// comparando contra PDFs oficiais do Santander e Itau).
//
// Bancos suportados: 033 Santander (carteira 104) + 341 Itau (carteira 109)
// + 237 Bradesco (carteira 09 — usado na cessao ao Acreditar FIDC)
// + 310 Vortx DTVM (carteira 021 — cobranca em garantia da DelMonte).
// Outros bancos: lancar erro (`BANCO_NAO_SUPORTADO`) — operador continua
// usando Diego ate adicionarmos a carteira aqui.
//
// Uso:
//   const { linhaDigitavel, codigoBarras } = calcular({
//     banco: '033', agencia: '0820', cedente: '3418790', nossoNumero: '0000000183660',
//     carteira: '104', valor: 527.66, vencimento: '20260603'
//   });
//
// ⚠️ No Santander o campo livre usa `cedente` (codigo do beneficiario), NAO
// `conta` — passar a chave errada zera essas 7 posicoes e a linha sai diferente
// sem reclamar. Quem chama de verdade (services/protheusBoleto.js) resolve o
// cedente por banco antes de chamar aqui.
//
// Os campos NN/agencia/conta sao normalizados (apenas digitos). Valor pode
// vir como number ou string. Vencimento aceita 'YYYYMMDD' ou 'YYYY-MM-DD'
// ou Date.

const onlyDigits = (v) => String(v == null ? '' : v).replace(/\D/g, '');
const pad = (v, n, c = '0') => onlyDigits(v).padStart(n, c).slice(-n);

// Fator de vencimento Febraban — apos o overflow 9999 em fev/2025, a base foi
// realocada pra 22/02/2025 com fator 1000.
const FATOR_BASE = Date.UTC(2025, 1, 22);   // 22/02/2025 (mes 0-indexed)
const MS_DIA = 86400000;

function fatorVencimento(venc) {
  let dt;
  if (venc instanceof Date) {
    dt = Date.UTC(venc.getUTCFullYear(), venc.getUTCMonth(), venc.getUTCDate());
  } else {
    const s = String(venc || '').replace(/\D/g, '');
    if (s.length !== 8) throw new Error(`vencimento invalido: ${venc}`);
    dt = Date.UTC(+s.slice(0, 4), +s.slice(4, 6) - 1, +s.slice(6, 8));
  }
  const dias = Math.round((dt - FATOR_BASE) / MS_DIA) + 1000;
  if (dias < 1000 || dias > 9999) throw new Error(`fator de vencimento fora do range (${dias})`);
  return String(dias).padStart(4, '0');
}

// Mod 10 — DV de cada campo da linha digitavel (10 chars) e do DAC Itau.
// Pesos 2,1,2,1,... DA DIREITA PRA ESQUERDA. Soma dos digitos (>= 10 vira
// soma dos dois). DV = (10 - soma%10) % 10.
function mod10(numStr) {
  const s = onlyDigits(numStr);
  let soma = 0, peso = 2;
  for (let i = s.length - 1; i >= 0; i--) {
    const p = parseInt(s[i], 10) * peso;
    soma += p >= 10 ? Math.floor(p / 10) + (p % 10) : p;
    peso = peso === 2 ? 1 : 2;
  }
  return (10 - (soma % 10)) % 10;
}

// Mod 11 — DV geral do codigo de barras. Pesos 2..9 ciclicos DA DIREITA PRA
// ESQUERDA. resto = soma%11. DV = 11-resto. Se DV == 0, 10, 11 → 1 (Febraban).
function mod11(numStr) {
  const s = onlyDigits(numStr);
  let soma = 0, peso = 2;
  for (let i = s.length - 1; i >= 0; i--) {
    soma += parseInt(s[i], 10) * peso;
    peso = peso === 9 ? 2 : peso + 1;
  }
  const dv = 11 - (soma % 11);
  return (dv === 0 || dv > 9) ? 1 : dv;
}

// Campo livre Santander 033 — layout cobranca registrada:
//   1     Fixo "9" (cobranca com registro)
//   2-8   Cedente (cod beneficiario, 7 digitos)
//   9-21  Nosso Numero (13 digitos)
//   22    IOF (0 para empresas comuns)
//   23-25 Carteira (3 digitos: 101 simples, 104 com registro/penhor, etc.)
function campoLivreSantander({ cedente, nossoNumero, carteira }) {
  const c = pad(cedente, 7);
  const nn = pad(nossoNumero, 13);
  const cart = pad(carteira || '104', 3);
  return '9' + c + nn + '0' + cart;
}

// Campo livre Itau 341 — layout cobranca registrada:
//   1-3   Carteira (3 digitos: 109, 175, 107, etc.)
//   4-11  Nosso Numero (8 digitos, SEM o DAC)
//   12    DAC NN (mod10 sobre agencia+conta+carteira+NN)
//   13-16 Agencia (4 digitos)
//   17-21 Conta (5 digitos, SEM DV)
//   22    DAC Conta (mod10 sobre agencia+conta)
//   23-25 Zeros "000"
function campoLivreItau({ agencia, conta, nossoNumero, carteira }) {
  const ag = pad(agencia, 4);
  const cc = pad(conta, 5);
  const cart = pad(carteira || '109', 3);
  const nn = pad(nossoNumero, 8);
  const dacNN = mod10(ag + cc + cart + nn);
  const dacConta = mod10(ag + cc);
  return cart + nn + dacNN + ag + cc + dacConta + '000';
}

// Campo livre Bradesco 237 — layout cobranca registrada:
//   1-4    Agencia (4 digitos, sem DV)
//   5-6    Carteira (2 digitos: 09 cobranca simples com registro, 06, 19...)
//   7-17   Nosso Numero (11 digitos, SEM o DV)
//   18-24  Conta (7 digitos, sem DV)
//   25     Zero fixo
// ✅ Validado digito a digito contra o boleto OFICIAL do Acreditar FIDC
//    (docs/FIDIC/*.pdf): ag 2372 + cart 09 + NN 00000015765 + cc 0039947 + 0
//    => linha 23792.37205 90000.001579 65003.994707 3 17120000015459.
function campoLivreBradesco({ agencia, conta, nossoNumero, carteira }) {
  return pad(agencia, 4) + pad(carteira || '09', 2) + pad(nossoNumero, 11) + pad(conta, 7) + '0';
}

// Campo livre Vortx DTVM 310 (Grafeno; cobranca em garantia da DelMonte) —
// manual "Banco 310 - V1.1", p. 20-24:
//   1-4    Agencia (4 posicoes)
//   5-14   Conta COM digito (10, zeros a esquerda)
//   15-25  Nosso Numero (11 digitos, SEM o DV)
// ✅ Validado contra o exemplo do manual: 31090.01903 00000.026005 00000.572156 1
//    39330000283743 (bloco da agencia "0019").
// 🔴 18/12/2026 — boleto EMITIDO PELA VORTX para um titulo nosso (PED/098595/03,
//    docs/financeiro/Del Monte/NetFactorBoleto...pdf): 31090.00103 11974.615400
//    00100.089663 1 16880000299001. O bloco da agencia e' "0001", SEM digito —
//    a leitura "0001-9 -> 0019" (nossa e do COBR001 R44) estava errada e gerava
//    uma linha diferente da registrada. O agenciaDv agora e' opcional e so
//    entra quando informado (o exemplo do manual continua reproduzivel).
// O digito da CONTA e' obrigatorio: sem ele a linha sairia com outro campo
// livre sem dar erro.
function campoLivreVortx({ agencia, agenciaDv, conta, contaDv, nossoNumero }) {
  if (!onlyDigits(contaDv)) {
    throw new Error('Banco 310: falta o digito da conta (vai no campo livre).');
  }
  return pad(onlyDigits(agencia) + onlyDigits(agenciaDv), 4)
    + pad(onlyDigits(conta) + onlyDigits(contaDv), 10)
    + pad(nossoNumero, 11);
}

// Monta o codigo de barras (44) a partir do "sem DV" (43) e DV geral.
// Pos 1-4 = ID+Moeda, pos 5 = DV, pos 6-19 = fator+valor, pos 20-44 = livre.
function montarCodigoBarras({ banco, fator, valor, campoLivre }) {
  const moeda = '9';
  const valStr = String(Math.round(Number(valor) * 100)).padStart(10, '0');
  if (valStr.length > 10) throw new Error(`valor muito alto: ${valor}`);
  const semDv = pad(banco, 3) + moeda + fator + valStr + campoLivre;
  if (semDv.length !== 43) throw new Error(`codigo de barras sem DV tem ${semDv.length} chars (esperado 43)`);
  const dv = mod11(semDv);
  return semDv.slice(0, 4) + dv + semDv.slice(4);
}

// Codigo de barras (44) → linha digitavel (47) com DVs intercalados.
// Posicoes do barras pra cada campo:
//   Campo 1: barras[0:4] + barras[19:24]  (ID+Moeda+5 primeiros livres)
//   Campo 2: barras[24:34]                 (proximos 10 livres)
//   Campo 3: barras[34:44]                 (ultimos 10 livres)
//   Campo 4: barras[4]                     (DV geral)
//   Campo 5: barras[5:19]                  (fator + valor)
function montarLinhaDigitavel(cb) {
  if (cb.length !== 44) throw new Error(`codigoBarras tem ${cb.length} chars (esperado 44)`);
  const c1 = cb.slice(0, 4) + cb.slice(19, 24);     // 9 chars (sem DV1)
  const c2 = cb.slice(24, 34);                       // 10 chars
  const c3 = cb.slice(34, 44);                       // 10 chars
  const dv1 = mod10(c1);
  const dv2 = mod10(c2);
  const dv3 = mod10(c3);
  const dvg = cb[4];
  const fv = cb.slice(5, 19);
  const c1f = c1 + String(dv1);
  const c2f = c2 + String(dv2);
  const c3f = c3 + String(dv3);
  // Formato Santander/Itau de exibicao: AAAAA.BBBBB CCCCC.DDDDDD EEEEE.FFFFFF G HHHHHHHHHHHHHH
  return `${c1f.slice(0, 5)}.${c1f.slice(5)} ${c2f.slice(0, 5)}.${c2f.slice(5)} ${c3f.slice(0, 5)}.${c3f.slice(5)} ${dvg} ${fv}`;
}

// ============== API publica ==============
function calcular(opts) {
  if (!opts) throw new Error('opts obrigatorio');
  const banco = pad(opts.banco, 3);
  const fator = fatorVencimento(opts.vencimento);

  let campoLivre;
  switch (banco) {
    case '033':
      campoLivre = campoLivreSantander(opts);
      break;
    case '341':
      campoLivre = campoLivreItau(opts);
      break;
    case '237':
      campoLivre = campoLivreBradesco(opts);
      break;
    case '310':
      campoLivre = campoLivreVortx(opts);
      break;
    default:
      const err = new Error(`Banco ${banco} ainda nao suportado (BANCO_NAO_SUPORTADO).`);
      err.code = 'BANCO_NAO_SUPORTADO';
      throw err;
  }

  if (campoLivre.length !== 25) {
    throw new Error(`campo livre tem ${campoLivre.length} chars (esperado 25): ${campoLivre}`);
  }

  const codigoBarras = montarCodigoBarras({ banco, fator, valor: opts.valor, campoLivre });
  const linhaDigitavel = montarLinhaDigitavel(codigoBarras);
  return { linhaDigitavel, codigoBarras };
}

// Como o nosso numero deve APARECER (tela, PDF, e-mail) — o banco imprime com
// um tamanho fixo e a gente guardava o valor cru, o que fazia o mesmo numero
// parecer dois. Caso real 09/10/2026: titulo FT/OMN167488/06 com E1_NUMBCO
// '00207187'; o Santander imprime '0000000207187' (13 posicoes, a ultima e' o
// DV). Mesmo numero, so que a intranet mostrava 8 digitos e o financeiro
// estranhou. O codigo de barras sempre esteve certo — ele ja padroniza por
// dentro (campoLivreSantander faz pad 13).
//
// Santander e Vortx (310) tem formato definido aqui. Itau e Bradesco ficam como
// estao: nao temos boleto oficial deles em mãos pra conferir o formato impresso,
// e inventar um palpite bonito seria pior do que mostrar o valor cru.
// Vortx: "00010008878-9" (COBR001 R44, campo nosso_numero_formatado) — o DV nao
// fica gravado no E1_NUMBCO, e' calculado aqui.
function formatarNossoNumero(banco, nn) {
  const b = pad(banco, 3);
  const n = onlyDigits(nn);
  if (!n) return '';
  if (b === '033') return n.padStart(13, '0');
  if (b === '310') return `${pad(n, 11)}-${dvNossoNumeroVortx(n)}`;
  return String(nn == null ? '' : nn).trim();
}

/**
 * DV do nosso numero na Vortx (310): modulo 11 base 7 sobre "21" (carteira) +
 * nosso numero(11), pesos 2..7 da direita para a esquerda. Resto 0 ou 1 -> '0'
 * (diferente do Bradesco, aqui nao existe 'P'); senao 11 - resto. Regra do
 * manual, implementada igual no COBR001 R44 (1/089853/05 -> 00010008878-9).
 */
function dvNossoNumeroVortx(nn) {
  const s = ('21' + pad(nn, 11)).split('').reverse();
  let soma = 0, peso = 2;
  for (const d of s) { soma += Number(d) * peso; peso = peso === 7 ? 2 : peso + 1; }
  const resto = soma % 11;
  return resto < 2 ? '0' : String(11 - resto);
}

/**
 * DV do nosso numero no Bradesco: modulo 11 base 7 sobre carteira(2) +
 * nosso numero(11), pesos 2..7 da direita para a esquerda. Resto 0 -> '0',
 * resto 1 -> 'P', senao 11 - resto. Conferido nas 363 linhas do retorno real
 * do Grupo BFC (30/09/2026), inclusive os 33 com DV 'P'.
 */
function dvNossoNumeroBradesco(carteira, nn) {
  const s = (pad(carteira, 2) + pad(nn, 11)).split('').reverse();
  let soma = 0, peso = 2;
  for (const d of s) { soma += Number(d) * peso; peso = peso === 7 ? 2 : peso + 1; }
  const resto = soma % 11;
  if (resto === 0) return '0';
  if (resto === 1) return 'P';
  return String(11 - resto);
}

/**
 * Nosso numero como o Bradesco imprime no boleto: "09/99111230029-4" (BFC).
 * semCarteira: "00000031912-3" (ficha do Acreditar) — o DV continua calculado
 * com a carteira.
 */
function nossoNumeroBradescoImpresso(carteira, nn, { semCarteira = false } = {}) {
  const n = pad(nn, 11);
  const dv = dvNossoNumeroBradesco(carteira, n);
  return semCarteira ? `${n}-${dv}` : `${pad(carteira, 2)}/${n}-${dv}`;
}

module.exports = { calcular, fatorVencimento, mod10, mod11, formatarNossoNumero, dvNossoNumeroBradesco, nossoNumeroBradescoImpresso, dvNossoNumeroVortx };
