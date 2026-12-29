// services/cobrancaStatus.js — fonte ÚNICA dos status de cobrança (valor + rótulo).
//
// Dois níveis (09/11/2026):
//   - CLIENTE: RECUPERAVEL / NAO_RECUPERAVEL / JURIDICO e, desde 29/12/2026, as
//     três versões RECOMPRA_* (STATUS_CLIENTE_LIST),
//     escolha da equipe, sem vínculo com os títulos. Jurídico segue também como
//     sub-status de título.
//   - TÍTULO (sub-status): a lista STATUS_LIST abaixo. É ela que o filtro
//     escondido do dashboard usa (config + validação).
// Valores antigos de status do CLIENTE (Em cobrança, Recompra…) continuam gravados
// até a equipe reclassificar o cliente — rótulo em LABELS para exibir. Depois da
// reclassificação, serão removidos (decisão do usuário, 09/11).
//
// As duas listas saem em ordem alfabética do rótulo (pedido de 29/12/2026).

const ordenar = (lista) => [...lista].sort((a, b) => a.label.localeCompare(b.label, 'pt-BR'));

const STATUS_CLIENTE_LIST = ordenar([
  { value: 'RECUPERAVEL',     label: 'Recuperável' },
  { value: 'NAO_RECUPERAVEL', label: 'Não recuperável' },
  { value: 'JURIDICO',        label: 'Jurídico' },
  { value: 'RECOMPRA_RECUPERAVEL', label: 'Recompra – Recuperável' },
  { value: 'RECOMPRA_NAO_RECUP',   label: 'Recompra – Não recuperável' },
  { value: 'RECOMPRA_JURIDICO',    label: 'Recompra – Jurídico' }
]);

const STATUS_LIST = ordenar([
  { value: 'SOLICITACAO_BAIXA_CR', label: 'Solicitação de baixa CR' },
  { value: 'RECOMPRA',            label: 'Recompra' },
  { value: 'NEGOCIANDO',          label: 'Em cobrança' },
  { value: 'PROMESSA',            label: 'Promessa' },
  { value: 'ACORDO_EM_ANDAMENTO', label: 'Acordo em dia' },
  { value: 'ACORDO_QUEBRADO',     label: 'Acordo quebrado' },
  { value: 'CONFISSAO_DIVIDA',    label: 'Contrato de Confissão de Dívida' },
  { value: 'RETENCAO',            label: 'Retenção' },
  { value: 'DISTRATO',            label: 'Distrato' },
  { value: 'DEVOLUCAO',           label: 'Devolução' },
  { value: 'AJUSTE_INTERNO',      label: 'Ajuste interno' },
  { value: 'SEM_RETORNO',         label: 'Sem resposta/retorno do cliente' },
  { value: 'PROTESTO',            label: 'Protesto' },
  { value: 'JURIDICO',            label: 'Jurídico' },
  { value: 'ACORDO_JURIDICO',     label: 'Acordo Jurídico' },
  { value: 'TERCEIRIZADA',        label: 'Terceirizada' },
  { value: 'NEGATIVADO',          label: 'Negativado' },
  // Régua de cobrança (30/11/2026) — value cabe em varchar(20)
  { value: 'COMUNIC_NEGATIVACAO',  label: 'Comunicado de negativação' },
  { value: 'NEGATIVACAO',          label: 'Negativação' },
  { value: 'NOTIF_PROTESTO',       label: 'Notificação de protesto' },
  { value: 'ENVIO_PROTESTO',       label: 'Envio a Protesto' },
  { value: 'NOTIF_BLOQ_SCANNER',   label: 'Notificação de Bloqueio Scanner/Papaya' },
  { value: 'SUSPENSO_PORTAL',      label: 'Suspenso no Portal (Franquia)' },
  { value: 'PERDA',              label: 'Perda' }
]);

// Sub-status retirados da lista em 29/12/2026. Não podem mais ser escolhidos, mas
// os títulos já marcados mantêm o registro até a equipe reclassificar.
const STATUS_ANTIGOS = [
  { value: 'AVISO_ATRASO',         label: 'Aviso de atraso' },
  { value: 'AVISO_ATRASO_2',       label: '2º aviso de atraso' },
  { value: 'COBRANCA_ATIVA',       label: 'Cobrança Ativa' },
  { value: 'COBR_POS_NEGATIVACAO', label: 'Cobrança Pós Negativação' },
  { value: 'COBR_POS_PROTESTO',    label: 'Cobrança Pós protesto' },
  { value: 'RETORNO_TERCEIRIZADA', label: 'Retorno formal da terceirizada' }
];

const STATUS_VALIDOS = STATUS_LIST.map((s) => s.value);
const STATUS_SET = new Set(STATUS_VALIDOS);

const STATUS_CLIENTE_SET = new Set(STATUS_CLIENTE_LIST.map((s) => s.value));

// Rótulo de qualquer status gravado (cliente, título ou valor antigo do cliente).
const LABELS = Object.fromEntries([...STATUS_ANTIGOS, ...STATUS_CLIENTE_LIST, ...STATUS_LIST].map((s) => [s.value, s.label]));

module.exports = {
  STATUS_LIST, STATUS_VALIDOS, STATUS_SET, STATUS_ANTIGOS,
  STATUS_CLIENTE_LIST, STATUS_CLIENTE_SET, LABELS
};
