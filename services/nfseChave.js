// services/nfseChave.js — chave de acesso da NFS-e Nacional (50 posições):
//   município 7 | ambiente gerador 1 | tipo inscrição 1 | CNPJ 14 | nº da NFS-e 13 | AAMM 4 | código 9 | DV 1
//
// ⚠️ A chave tem LETRAS: desde 14/12/2026 o portal (Emissor Web) usa letras no código.
// Tratar como "só dígitos" corta a chave. DV = módulo 11 (pesos 2 a 9), letra valendo
// ASCII - 48 — regra conferida em chaves reais, com e sem letra (29/12/2026).

const FORMATO = /^\d{9}[0-9A-Z]{14}\d{17}[0-9A-Z]{9}\d$/;

function digitoVerificador(base) {
  let soma = 0, peso = 2;
  for (let i = base.length - 1; i >= 0; i--) {
    soma += (base.charCodeAt(i) - 48) * peso;
    peso = peso === 9 ? 2 : peso + 1;
  }
  const d = 11 - (soma % 11);
  return d >= 10 ? 0 : d;
}

// Limpa e confere a chave colada. erro = mensagem para a tela (null = chave válida).
function analisarChave(valor, cnpjPrestador = '') {
  const chave = String(valor == null ? '' : valor).replace(/[^0-9a-z]/gi, '').toUpperCase();
  const recusa = (erro) => ({ chave, numero: '', anoMes: '', erro });
  if (chave.length !== 50) return recusa(`A chave da NFS-e tem 50 caracteres, entre números e letras (recebidos ${chave.length}).`);
  if (cnpjPrestador.length === 14 && chave.slice(9, 23) !== cnpjPrestador) {
    return recusa(`A chave não contém o CNPJ do prestador (${cnpjPrestador}) — confira se copiou a chave certa.`);
  }
  if (!FORMATO.test(chave) || String(digitoVerificador(chave.slice(0, 49))) !== chave[49]) {
    return recusa('A chave tem algum caractere errado (o dígito verificador não confere). Copie de novo do portal.');
  }
  return { chave, numero: String(Number(chave.slice(23, 36))), anoMes: `20${chave.slice(36, 38)}-${chave.slice(38, 40)}`, erro: null };
}

const hojeBrasilia = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'America/Sao_Paulo' });

// Data de emissão (AAAA-MM-DD) copiada do portal; a chave só traz o mês. Meio-dia de
// Brasília: a VPS roda em UTC e a meia-noite cairia no dia anterior.
function analisarEmissao(valor, anoMes, hoje = hojeBrasilia()) {
  const v = String(valor == null ? '' : valor).trim();
  const d = new Date(`${v}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v) || isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== v) {
    return { em: null, erro: 'Informe a data de emissão da NFS-e, como está no portal.' };
  }
  if (v.slice(0, 7) !== anoMes) {
    return { em: null, erro: `A chave é de uma NFS-e emitida em ${anoMes.slice(5)}/${anoMes.slice(0, 4)}. Confira a data e a chave.` };
  }
  if (v > hoje) return { em: null, erro: 'A data de emissão está no futuro.' };
  return { em: `${v}T12:00:00-03:00`, erro: null };
}

module.exports = { analisarChave, analisarEmissao };
