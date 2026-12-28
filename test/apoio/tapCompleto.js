// Um TAP com as 11 seções preenchidas. gestor = Bia (2), patrocinador = Max (5).
const { inicial } = require('../../services/tapModelo');

function completo() {
  const c = inicial({ titulo: 'Portal do representante', descricao: 'Pedidos por planilha', categoria: 'Sistemas', setor: 'FISCAL', solicitante: 'Ana Souza' });
  Object.assign(c.identificacao, { patrocinador: 5, gestor: 2, responsavel: 'Rui TI', inicio: '2027-01-10', conclusao: '2027-06-30' });
  c.contexto.justificativa = 'Reduz erros e retrabalho';
  Object.assign(c.objetivos, { geral: 'Pedidos em um só lugar', especificos: ['Fim da planilha', 'Status em tempo real'] });
  Object.assign(c.escopo, { dentro: ['Portal web'], fora: ['Aplicativo'] });
  c.entregaveis.itens = [{ entregavel: 'Portal', descricao: 'Site com login', aceite: 'Homologado pela área' }];
  c.cronograma.etapas.forEach((e, i) => Object.assign(e, { responsavel: 'TI', data: `2027-0${Math.min(i + 1, 6)}-15` }));
  c.recursos.humanos = [{ profissional: 'Desenvolvedor', responsabilidade: 'Construir' }];
  c.recursos.tecnologicos = 'Servidor atual';
  c.recursos.investimentos.forEach((x, i) => { x.valor = i * 100000; });
  c.interessados.itens.forEach(x => Object.assign(x, { interessado: x.interessado || 'Fulano', area: 'TI' }));
  c.riscos.itens.forEach(x => Object.assign(x, { impacto: 'Médio', acao: 'Acompanhar' }));
  Object.assign(c.riscos, { premissas: 'Equipe disponível', restricoes: 'Orçamento do ano' });
  c.indicadores.itens.forEach(x => { x.meta = '100%'; });
  c.governanca.frequencia = 'Semanal';
  return c;
}
module.exports = { completo };
