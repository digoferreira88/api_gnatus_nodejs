// services/chamadoRegras.js — status, prazo e atraso dos chamados de TI. Só regra, sem banco.
const { TIPOS } = require('./chamadoTipos');

const COMPRA = ['ORCAMENTO', 'APROVACAO', 'COMPRAS'];
const TRABALHO = ['EM_ATENDIMENTO', 'AGUARDANDO_USUARIO', ...COMPRA];
const ABERTOS = ['NOVO', ...TRABALHO];                 // contam prazo
const FINAIS = ['ENCERRADO', 'CANCELADO'];
const STATUS = [...ABERTOS, 'RESOLVIDO', ...FINAIS];
const PRIORIDADES = ['BAIXA', 'MEDIA', 'ALTA', 'URGENTE'];

const ROTULO_STATUS = {
  NOVO: 'Novo', EM_ATENDIMENTO: 'Em atendimento', AGUARDANDO_USUARIO: 'Aguardando usuário', ORCAMENTO: 'Orçamento',
  APROVACAO: 'Aprovação', COMPRAS: 'Compras', RESOLVIDO: 'Resolvido', ENCERRADO: 'Encerrado', CANCELADO: 'Cancelado'
};
const ROTULO_PRIORIDADE = { BAIXA: 'Baixa', MEDIA: 'Média', ALTA: 'Alta', URGENTE: 'Urgente' };

function podeMudar(de, para, ator) {
  if (de === para) return false;
  if (de === 'RESOLVIDO') return para === 'ENCERRADO' || para === 'EM_ATENDIMENTO';
  if (ator !== 'TI') return de === 'NOVO' && para === 'CANCELADO';
  if (de === 'ENCERRADO') return para === 'EM_ATENDIMENTO';
  return ABERTOS.includes(de) && [...TRABALHO, 'RESOLVIDO', 'CANCELADO'].includes(para);
}

// O servidor roda em UTC: a data do chamado é a de Brasília.
const hojeSP = (agora = new Date()) => new Intl.DateTimeFormat('en-CA',
  { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit' }).format(agora);

function somarDias(data, dias) {
  const d = new Date(`${data}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + dias);
  return d.toISOString().slice(0, 10);
}

function prazoInicial({ dias, tipo, respostas, hoje }) {
  const campo = TIPOS[tipo].prazoDoCampo;
  if (campo && respostas[campo]) return respostas[campo];
  return dias ? somarDias(hoje, dias) : null;
}

const estaAtrasado = ({ status, prazo }, hoje) => !!prazo && ABERTOS.includes(status) && prazo < hoje;

module.exports = { STATUS, ABERTOS, TRABALHO, COMPRA, FINAIS, PRIORIDADES, ROTULO_STATUS, ROTULO_PRIORIDADE,
  podeMudar, hojeSP, somarDias, prazoInicial, estaAtrasado };
