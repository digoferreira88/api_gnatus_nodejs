// services/painelAviso.js — regras dos avisos semanais aos gestores (Gestão à
// Vista). Funções puras: o banco e o envio ficam em services/painelAvisoGravar.js.
//
// Datas de calendário são texto 'YYYY-MM-DD' no fuso de Brasília (sem horário de
// verão desde 2019, então -03:00 fixo, como em painelRegua.inicioDaRegua).
//
// Ciclo = o dia do envio da semana: a segunda (ou o dia configurado), empurrado
// para o próximo dia útil se for feriado. O primeiro ciclo de cada mês é o
// fechamento do mês anterior; o lembrete sai 2 dias depois, em dia útil.

const trim = (v) => String(v == null ? '' : v).trim();

// ---------- calendário ----------
const DIA_MS = 864e5;
const BRT_MS = 3 * 3600e3;
const MESES = ['janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho', 'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro'];

const meioDia = (dia) => new Date(`${dia}T12:00:00Z`);
const somarDias = (dia, n) => new Date(meioDia(dia).getTime() + n * DIA_MS).toISOString().slice(0, 10);
const diaDaSemana = (dia) => meioDia(dia).getUTCDay();   // 0 = domingo
const meiaNoite = (dia) => new Date(`${dia}T00:00:00-03:00`);
const diaEm = (data) => new Date(new Date(data).getTime() - BRT_MS).toISOString().slice(0, 10);   // dia de Brasília
const primeiroDoMes = (dia) => `${dia.slice(0, 7)}-01`;
const mesSeguinte = (dia1) => somarDias(`${dia1.slice(0, 7)}-28`, 4).slice(0, 7) + '-01';
const mesAnterior = (dia1) => somarDias(dia1, -1).slice(0, 7) + '-01';
const ddmm = (dia) => `${dia.slice(8, 10)}/${dia.slice(5, 7)}`;
const nomeDoMes = (dia1) => `${MESES[Number(dia1.slice(5, 7)) - 1]} de ${dia1.slice(0, 4)}`;

function diaUtil(dia, feriados = []) {
  const d = diaDaSemana(dia);
  return d >= 1 && d <= 5 && !feriados.includes(dia);
}

function proximoDiaUtil(dia, feriados = []) {
  let d = dia;
  for (let i = 0; i < 15 && !diaUtil(d, feriados); i++) d = somarDias(d, 1);
  return d;
}

const segundaDa = (dia) => somarDias(dia, -((diaDaSemana(dia) + 6) % 7));

function cicloDaSemana(hoje, { avisoDia = 1, feriados = [] } = {}) {
  return proximoDiaUtil(somarDias(segundaDa(hoje), Math.min(Math.max(Number(avisoDia) || 1, 1), 5) - 1), feriados);
}

function ehFechamento(ciclo, cfg = {}) {
  const anterior = cicloDaSemana(somarDias(segundaDa(ciclo), -7), cfg);
  if (anterior.slice(0, 7) === ciclo.slice(0, 7)) return { fechamento: false, mesRef: null };
  return { fechamento: true, mesRef: mesAnterior(primeiroDoMes(ciclo)) };
}

const diaDoLembrete = (ciclo, feriados = []) => proximoDiaUtil(somarDias(ciclo, 2), feriados);

// ---------- períodos ----------
// Fim do período para o rótulo: meia-noite exata pertence ao dia anterior
const diaDoFim = (ate) => diaEm(new Date(ate).getTime() - 1);

function periodos({ agora, fechamento, mesRef }) {
  if (fechamento) {
    const atual = { de: meiaNoite(mesRef), ate: meiaNoite(mesSeguinte(mesRef)), rotulo: nomeDoMes(mesRef) };
    const ant = mesAnterior(mesRef);
    return { atual, anterior: { de: meiaNoite(ant), ate: meiaNoite(mesRef), rotulo: nomeDoMes(ant) } };
  }
  const hoje = diaEm(agora);
  const ini = primeiroDoMes(hoje);
  const de = meiaNoite(ini);
  const ate = new Date(agora);
  const deAnt = meiaNoite(mesAnterior(ini));
  const ateAnt = new Date(Math.min(deAnt.getTime() + (ate.getTime() - de.getTime()), de.getTime()));
  return {
    atual: { de, ate, rotulo: `${ddmm(ini)} a ${ddmm(diaDoFim(ate))}` },
    anterior: { de: deAnt, ate: ateAnt, rotulo: `${ddmm(mesAnterior(ini))} a ${ddmm(diaDoFim(ateAnt))}` }
  };
}

module.exports = {
  // calendário
  diaUtil, proximoDiaUtil, cicloDaSemana, ehFechamento, diaDoLembrete, periodos,
  somarDias, diaEm, meiaNoite, ddmm, nomeDoMes, MESES,
  trim
};
