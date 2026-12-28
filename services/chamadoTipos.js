// services/chamadoTipos.js — catálogo dos chamados de TI: tipos, perguntas e validação.
//
// O front desenha o formulário a partir daqui (GET /chamados/tipos). Nome, dias de prazo
// e ativo/inativo são editáveis pela TI em tab_ti_chamado_tipo (migration 164); as
// perguntas mudam só no código. Listas trazidas do pipe 15 do Pipefy em 28/12/2026.
//
// Campo: { id, rotulo, tipo: texto|longo|data|escolha|lista, opcoes?, obrigatorio,
//          quando?: { campo, tem } }  → só vale quando a lista `campo` contém `tem`.

const SISTEMAS = ['Protheus', 'Pipedrive', 'Pipefy', 'Fracttal (Gnatus Care)', 'Pastas da rede local', 'Sults',
  'Omie', 'RD Conversas', 'RD CRM', 'RD Marketing', 'Digisac', 'Callpage', 'Intranet', 'Portal Venda de Peças',
  'E-mail', 'Wi-Fi', 'VPN', 'Outro'];
const EQUIPAMENTOS = ['Notebook', 'Segundo monitor', 'Headset', 'Suporte para notebook', 'Teclado', 'Mouse', 'Impressora', 'Outros'];
const SOFTWARES = ['Pacote Office', 'Outro'];
const CHECKLIST = ['AD', 'E-mail', 'Protheus', 'Pipefy', 'Intranet', 'VPN', 'Crachá/tag'];

const campo = (tipo) => (id, rotulo, extra = {}) => ({ id, rotulo, tipo, obrigatorio: true, ...extra });
const texto = campo('texto');
const longo = campo('longo');
const data = campo('data');
const escolha = campo('escolha');
const lista = campo('lista');

const acessos = (obrigatorio) => {
  const se = (tem) => ({ quando: { campo: 'sistemas', tem } });
  return [
    lista('sistemas', 'Quais acessos são necessários?', { opcoes: SISTEMAS, obrigatorio }),
    texto('copiar_protheus', 'Copiar o perfil do Protheus de qual colaborador?', se('Protheus')),
    texto('copiar_intranet', 'Copiar o perfil da Intranet de qual colaborador?', se('Intranet')),
    texto('copiar_digisac', 'Copiar o perfil do Digisac de qual colaborador?', se('Digisac')),
    escolha('perfil_pipefy', 'Perfil no Pipefy', { opcoes: ['Membro do pipe', 'Visão restrita', 'Somente leitura', 'Apenas formulário inicial'], ...se('Pipefy') }),
    longo('pastas', 'Quais pastas da rede?', se('Pastas da rede local')),
    escolha('pastas_existem', 'Essas pastas já existem no servidor?', { opcoes: ['Sim', 'Não'], ...se('Pastas da rede local') }),
    texto('outro_acesso', 'Qual outro acesso?', se('Outro'))
  ];
};
const equipamentos = (obrigatorio) => [
  lista('equipamentos', 'Quais equipamentos?', { opcoes: EQUIPAMENTOS, obrigatorio }),
  longo('outros_equipamentos', 'Descreva os outros equipamentos', { quando: { campo: 'equipamentos', tem: 'Outros' } })
];
const softwares = (obrigatorio) => [
  lista('softwares', 'Quais softwares?', { opcoes: SOFTWARES, obrigatorio }),
  texto('outro_software', 'Qual outro software?', { quando: { campo: 'softwares', tem: 'Outro' } })
];

const tipo = (nome, campos = [], extra = {}) => ({ nome, dias: 15, campos, checklist: false, ...extra });

const TIPOS = {
  SUPORTE: tipo('Suporte técnico (help desk)'),
  ACESSO: tipo('Acesso', acessos(true), { checklist: true }),
  EMAIL: tipo('E-mail'),
  INTERNET: tipo('Internet', [
    escolha('problema', 'Qual é o problema?', { opcoes: ['Sem acesso via cabo', 'Sem acesso via Wi-Fi', 'Internet lenta',
      'Sinal de Wi-Fi fraco', 'Sem acesso a uma página específica', 'Outro tipo de problema'] })
  ]),
  REDE_LOCAL: tipo('Rede local', [
    escolha('problema', 'Qual é o problema?', { opcoes: ['Cabo de rede quebrado', 'Sem acesso às pastas do servidor'] })
  ]),
  IMPRESSORA: tipo('Suporte impressora', [longo('impressora_problema', 'Qual impressora e qual problema?')]),
  MANUTENCAO: tipo('Manutenção de equipamento', [longo('equipamento_problema', 'Qual equipamento e qual problema?')]),
  INSTALACAO_SOFTWARE: tipo('Instalação de software', softwares(true)),
  COMPRA_EQUIPAMENTO: tipo('Compra de equipamento', equipamentos(true)),
  COMPRA_SOFTWARE: tipo('Compra de software', softwares(true)),
  CHEGADA: tipo('Chegada de novo colaborador', [
    texto('colaborador', 'Nome completo do novo colaborador'),
    data('data_inicio', 'Data de início'),
    texto('setor_colaborador', 'Setor do novo colaborador'),
    texto('lider', 'Líder do setor'),
    ...equipamentos(false), ...softwares(false), ...acessos(false)
  ], { checklist: true, prazoDoCampo: 'data_inicio' }),
  DESLIGAMENTO: tipo('Desligamento de colaborador', [
    texto('colaborador', 'Nome completo do colaborador'),
    data('ultimo_dia', 'Último dia do colaborador'),
    texto('lider', 'Líder do setor')
  ], { checklist: true, prazoDoCampo: 'ultimo_dia' }),
  PROJETO: tipo('Desenvolvimento de projeto', [
    texto('projeto_nome', 'Nome do projeto'),
    escolha('categoria', 'Categoria', { opcoes: ['Sistemas', 'Infraestrutura', 'Segurança', 'ERP', 'BI', 'Automação', 'Outros'] }),
    longo('justificativa', 'Por que o projeto é necessário?'),
    longo('objetivo', 'Qual é o objetivo do projeto?'),
    texto('usuarios_chave', 'Usuários-chave do projeto')
  ], { dias: null }),
  TEMPLATE_WHATSAPP: tipo('Template para WhatsApp', [longo('texto_template', 'Texto do template')]),
  SUPORTE_PIPEFY: tipo('Suporte Pipefy', [
    texto('processo', 'Qual processo (pipe)?'),
    texto('link_card', 'Link do card')
  ])
};

const MAX = { texto: 300, longo: 5000 };
const invalido = (msg) => Object.assign(new Error(msg), { status: 400 });

function dataValida(v) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const d = new Date(`${v}T12:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
}

function lerCampo(f, valor) {
  if (f.tipo === 'lista') {
    if (valor == null) return null;
    if (!Array.isArray(valor)) throw invalido(`${f.rotulo}: envie uma lista.`);
    const itens = [...new Set(valor.map(String))];
    if (itens.some(i => !f.opcoes.includes(i))) throw invalido(`${f.rotulo}: opção inválida.`);
    return itens.length ? itens : null;
  }
  if (valor != null && typeof valor !== 'string') throw invalido(`${f.rotulo}: valor inválido.`);
  const v = (valor || '').trim();
  if (!v) return null;
  if (f.tipo === 'escolha' && !f.opcoes.includes(v)) throw invalido(`${f.rotulo}: opção inválida.`);
  if (f.tipo === 'data' && !dataValida(v)) throw invalido(`${f.rotulo}: data inválida.`);
  if (MAX[f.tipo] && v.length > MAX[f.tipo]) throw invalido(`${f.rotulo}: até ${MAX[f.tipo]} caracteres.`);
  return v;
}

// Devolve só o que pertence ao tipo e se aplica; lança 400 se faltar ou estiver errado.
function validarRespostas(codigo, respostas) {
  if (!Object.hasOwn(TIPOS, codigo)) throw invalido('Tipo de chamado inválido.');
  const r = respostas && typeof respostas === 'object' ? respostas : {};
  const limpas = {};
  for (const f of TIPOS[codigo].campos) {
    if (f.quando && !(limpas[f.quando.campo] || []).includes(f.quando.tem)) continue;
    const v = lerCampo(f, r[f.id]);
    if (v === null) {
      if (f.obrigatorio) throw invalido(`Preencha: ${f.rotulo}`);
      continue;
    }
    limpas[f.id] = v;
  }
  return limpas;
}

module.exports = { TIPOS, CHECKLIST, validarRespostas, dataValida };
