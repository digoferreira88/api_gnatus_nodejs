// services/tapModelo.js — o documento do TAP (Termo de Abertura de Projeto): seções, campos,
// valores iniciais, limpeza e pendências. Só regra, sem banco. A tela e o PDF são desenhados
// a partir de SECOES.
//
// Campo: { id, rotulo, tipo, opcoes?, colunas?, cedo?, dica? }
//   tipo: texto | longo | data | escolha | pessoa (id do usuário) | itens (lista de textos) | tabela
//   coluna: { id, rotulo, tipo: texto | data | escolha | dinheiro (centavos), opcoes? }
//   cedo: o solicitante precisa preencher para enviar à TI. Para assinatura, tudo é obrigatório.
const { dataValida } = require('./chamadoTipos');

const CATEGORIAS = ['Sistemas', 'Infraestrutura', 'Segurança', 'ERP', 'BI', 'Automação', 'Outros'];
const EXECUTOR = 'Tecnologia da Informação';
const PAPEIS = { SOLICITANTE: 'Solicitante', GESTOR: 'Gestor da área solicitante', SUPERVISOR_TI: 'Supervisor de T.I.', PATROCINADOR: 'Patrocinador / Diretoria' };

const f = (tipo) => (id, rotulo, extra = {}) => ({ id, rotulo, tipo, ...extra });
const texto = f('texto');
const longo = f('longo');
const data = f('data');
const escolha = f('escolha');
const pessoa = f('pessoa');
const itens = f('itens');
const dinheiro = f('dinheiro');
const tabela = (id, rotulo, colunas) => ({ id, rotulo, tipo: 'tabela', colunas });
const cedo = { cedo: true };

const SECOES = [
  { id: 'identificacao', titulo: 'Identificação do projeto', campos: [
    texto('nome', 'Nome do projeto', cedo),
    texto('area', 'Área solicitante', cedo),
    pessoa('patrocinador', 'Patrocinador (Sponsor)', { ...cedo, dica: 'Assina o termo pela diretoria.' }),
    pessoa('gestor', 'Gestor da área solicitante', { ...cedo, dica: 'Assina o termo pela área.' }),
    texto('responsavel', 'Gerente/Responsável pelo projeto'),
    data('inicio', 'Data prevista de início'),
    data('conclusao', 'Data prevista de conclusão'),
    escolha('prioridade', 'Prioridade', { opcoes: ['Alta', 'Média', 'Baixa'] }),
    escolha('categoria', 'Categoria', { opcoes: CATEGORIAS, ...cedo })
  ] },
  { id: 'contexto', titulo: 'Contextualização e justificativa', campos: [
    longo('situacao', 'Descrição', { ...cedo, dica: 'Cenário atual, problema ou oportunidade que motivou o projeto.' }),
    longo('justificativa', 'Justificativa', { ...cedo, dica: 'Por que o projeto é necessário e quais benefícios são esperados.' })
  ] },
  { id: 'objetivos', titulo: 'Objetivos do projeto', campos: [
    longo('geral', 'Objetivo geral', { ...cedo, dica: 'O principal resultado esperado.' }),
    itens('especificos', 'Objetivos específicos', cedo)
  ] },
  { id: 'escopo', titulo: 'Escopo do projeto', campos: [itens('dentro', 'Dentro do escopo'), itens('fora', 'Fora do escopo')] },
  { id: 'entregaveis', titulo: 'Entregáveis e resultados esperados', campos: [
    tabela('itens', 'Entregáveis', [texto('entregavel', 'Entregável'), texto('descricao', 'Descrição'), texto('aceite', 'Critério de aceite')])
  ] },
  { id: 'cronograma', titulo: 'Cronograma e marcos do projeto', campos: [
    tabela('etapas', 'Etapas', [texto('etapa', 'Etapa'), texto('responsavel', 'Responsável'), data('data', 'Data prevista')])
  ] },
  { id: 'recursos', titulo: 'Recursos necessários', campos: [
    tabela('humanos', 'Recursos humanos', [texto('profissional', 'Profissional / Área'), texto('responsabilidade', 'Responsabilidade')]),
    longo('tecnologicos', 'Recursos tecnológicos', { dica: 'Equipamentos, servidores, licenças, softwares, integrações e infraestrutura.' }),
    tabela('investimentos', 'Investimentos previstos', [texto('item', 'Item'), dinheiro('valor', 'Valor estimado')])
  ] },
  { id: 'interessados', titulo: 'Partes interessadas (stakeholders)', campos: [
    tabela('itens', 'Partes interessadas', [texto('interessado', 'Interessado'), texto('area', 'Área'), texto('participacao', 'Participação')])
  ] },
  { id: 'riscos', titulo: 'Riscos e restrições', campos: [
    tabela('itens', 'Riscos', [texto('risco', 'Risco / Restrição'), escolha('impacto', 'Impacto', { opcoes: ['Alto', 'Médio', 'Baixo'] }), texto('acao', 'Ação preventiva')]),
    longo('premissas', 'Premissas', { dica: 'Condições consideradas verdadeiras para o planejamento.' }),
    longo('restricoes', 'Restrições', { dica: 'Limitações de orçamento, prazo, tecnologia, infraestrutura ou equipe.' })
  ] },
  { id: 'indicadores', titulo: 'Indicadores de sucesso', campos: [
    tabela('itens', 'Indicadores', [texto('indicador', 'Indicador'), texto('meta', 'Meta esperada')])
  ] },
  { id: 'governanca', titulo: 'Governança e comunicação', campos: [
    texto('acompanhamento', 'Responsável pelo acompanhamento'),
    escolha('frequencia', 'Frequência de acompanhamento', { opcoes: ['Semanal', 'Quinzenal', 'Mensal'] }),
    texto('canal', 'Canal oficial de comunicação'),
    texto('registro', 'Registro de atividades e pendências'),
    texto('mudancas', 'Aprovação de mudanças de escopo')
  ] }
].map((s, i) => ({ ...s, numero: i + 1 }));

const MAX = { texto: 500, longo: 10000, itens: 1000 };
const MAX_LINHAS = 50;
const MAX_CENTAVOS = 99999999999;
const invalido = (msg) => Object.assign(new Error(msg), { status: 400 });

const vazioDe = { itens: () => [], tabela: () => [], data: () => null, pessoa: () => null, dinheiro: () => null };
const vazio = (c) => (vazioDe[c.tipo] ? vazioDe[c.tipo]() : '');
const emBranco = (v) => v === '' || v == null;

function limpar(c, valor) {
  if (valor == null) return vazio(c);
  if (c.tipo === 'pessoa') {
    if (valor === '') return null;
    if (!Number.isInteger(valor) || valor < 1 || valor > 2147483647) throw invalido(`${c.rotulo}: pessoa inválida.`);
    return valor;
  }
  if (c.tipo === 'dinheiro') {
    if (valor === '') return null;
    if (!Number.isInteger(valor) || valor < 0 || valor > MAX_CENTAVOS) throw invalido(`${c.rotulo}: valor inválido.`);
    return valor;
  }
  if (c.tipo === 'itens' || c.tipo === 'tabela') {
    if (!Array.isArray(valor)) throw invalido(`${c.rotulo}: envie uma lista.`);
    if (valor.length > MAX_LINHAS) throw invalido(`${c.rotulo}: até ${MAX_LINHAS} linhas.`);
    if (c.tipo === 'itens') return valor.map(v => limparTexto(c.rotulo, v, MAX.itens)).filter(Boolean);
    return valor.map(l => {
      if (!l || typeof l !== 'object') throw invalido(`${c.rotulo}: linha inválida.`);
      return Object.fromEntries(c.colunas.map(k => [k.id, limpar(k, l[k.id])]));
    }).filter(l => Object.values(l).some(v => !emBranco(v)));
  }
  const v = limparTexto(c.rotulo, valor, MAX[c.tipo] || 100);
  if (c.tipo === 'data') {
    if (v && !dataValida(v)) throw invalido(`${c.rotulo}: data inválida.`);
    return v || null;
  }
  if (c.tipo === 'escolha' && v && !c.opcoes.includes(v)) throw invalido(`${c.rotulo}: opção inválida.`);
  return v;
}
function limparTexto(rotulo, v, max) {
  if (typeof v !== 'string') throw invalido(`${rotulo}: valor inválido.`);
  // eslint-disable-next-line no-control-regex
  const t = v.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f]/g, '').trim();
  if (t.length > max) throw invalido(`${rotulo}: até ${max} caracteres.`);
  return t;
}

const secaoDe = (id) => SECOES.find(s => s.id === id);
function limparSecao(id, valor) {
  const s = secaoDe(id);
  if (!s || !valor || typeof valor !== 'object') throw invalido('Seção inválida.');
  return Object.fromEntries(s.campos.map(c => [c.id, limpar(c, valor[c.id])]));
}

function inicial({ titulo, descricao, categoria, setor, solicitante }) {
  const c = Object.fromEntries(SECOES.map(s => [s.id, Object.fromEntries(s.campos.map(k => [k.id, vazio(k)]))]));
  const linhas = (secao, campo, coluna, valores) => {
    const { colunas } = secaoDe(secao).campos.find(k => k.id === campo);
    c[secao][campo] = valores.map(v => ({ ...Object.fromEntries(colunas.map(k => [k.id, vazio(k)])), [coluna]: v }));
  };
  Object.assign(c.identificacao, { nome: titulo, area: setor, categoria, prioridade: 'Média' });
  c.contexto.situacao = descricao;
  linhas('cronograma', 'etapas', 'etapa', ['Levantamento de requisitos', 'Planejamento', 'Desenvolvimento / Implementação',
    'Testes e validação', 'Homologação', 'Implantação', 'Encerramento']);
  linhas('recursos', 'investimentos', 'item', ['Equipamentos', 'Licenças e sistemas', 'Serviços de terceiros', 'Outros custos']);
  linhas('interessados', 'itens', 'participacao', ['Patrocinador', 'Solicitante', 'Responsável técnico', 'Usuário-chave']);
  Object.assign(c.interessados.itens[1], { interessado: solicitante, area: setor });
  linhas('riscos', 'itens', 'risco', ['Indisponibilidade de recursos', 'Atraso de fornecedores', 'Incompatibilidade técnica', 'Resistência dos usuários']);
  linhas('indicadores', 'itens', 'indicador', ['Cumprimento do prazo', 'Cumprimento do orçamento', 'Atendimento aos requisitos', 'Satisfação dos usuários', 'Resultado operacional']);
  Object.assign(c.governanca, { acompanhamento: 'Departamento de T.I.', canal: 'Microsoft Teams / E-mail',
    registro: 'Ferramenta de gestão de projetos', mudancas: 'Patrocinador e responsável pelo projeto' });
  return c;
}

const incompleto = (c, v) => {
  if (c.tipo === 'itens') return !v.length;
  if (c.tipo === 'tabela') return !v.length || v.some(l => c.colunas.some(k => emBranco(l[k.id])));
  return emBranco(v);
};
// ate = 3: o que o solicitante precisa para enviar à TI. ate = 11: o documento inteiro, para assinatura.
function pendencias(conteudo, ate) {
  const faltas = [];
  for (const s of SECOES.filter(x => x.numero <= ate)) for (const c of s.campos) {
    if (ate <= 3 && !c.cedo) continue;
    if (incompleto(c, conteudo[s.id][c.id])) faltas.push({ secao: s.id, campo: c.id, rotulo: `${s.numero}. ${s.titulo}: ${c.rotulo}` });
  }
  const { inicio, conclusao } = conteudo.identificacao;
  if (inicio && conclusao && conclusao < inicio) faltas.push({ secao: 'identificacao', campo: 'conclusao', rotulo: '1. Identificação do projeto: a conclusão está antes do início' });
  return faltas;
}

const totalInvestimento = (c) => c.recursos.investimentos.reduce((t, i) => t + (i.valor || 0), 0);
const codigo = (n) => `TAP-TI-${String(n).padStart(3, '0')}`;
const rotuloVersao = (n) => `1.${n}`;

module.exports = { SECOES, PAPEIS, EXECUTOR, CATEGORIAS, inicial, limparSecao, pendencias, totalInvestimento, codigo, rotuloVersao };
