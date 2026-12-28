// Modelo do TAP (services/tapModelo.js): seções, valores iniciais, limpeza e pendências.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { SECOES, inicial, limparSecao, pendencias, totalInvestimento, codigo, rotuloVersao } = require('../services/tapModelo');
const { completo } = require('./apoio/tapCompleto');

const base = { titulo: 'Portal', descricao: 'Pedidos por planilha', categoria: 'Sistemas', setor: 'FISCAL', solicitante: 'Ana Souza' };
const campos = (l) => l.map(p => `${p.secao}.${p.campo}`);

test('são 11 seções, na ordem do modelo', () => {
  assert.deepEqual(SECOES.map(s => s.id), ['identificacao', 'contexto', 'objetivos', 'escopo', 'entregaveis', 'cronograma',
    'recursos', 'interessados', 'riscos', 'indicadores', 'governanca']);
  assert.deepEqual(SECOES.map(s => s.numero), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
});
test('nasce com o que o modelo já traz e com os dados da abertura', () => {
  const c = inicial(base);
  assert.deepEqual(c.cronograma.etapas.map(e => e.etapa), ['Levantamento de requisitos', 'Planejamento',
    'Desenvolvimento / Implementação', 'Testes e validação', 'Homologação', 'Implantação', 'Encerramento']);
  assert.equal(c.riscos.itens.length, 4);
  assert.equal(c.indicadores.itens.length, 5);
  assert.deepEqual(c.recursos.investimentos.map(i => i.item), ['Equipamentos', 'Licenças e sistemas', 'Serviços de terceiros', 'Outros custos']);
  assert.deepEqual(c.interessados.itens.map(i => i.participacao), ['Patrocinador', 'Solicitante', 'Responsável técnico', 'Usuário-chave']);
  assert.equal(c.contexto.situacao, base.descricao);
  assert.deepEqual([c.identificacao.nome, c.identificacao.area, c.identificacao.categoria], ['Portal', 'FISCAL', 'Sistemas']);
  for (const s of SECOES) assert.deepEqual(limparSecao(s.id, c[s.id]), c[s.id], s.id);   // salvar sem mexer não muda nada
});
test('total soma os investimentos em centavos', () => {
  const c = inicial(base);
  c.recursos.investimentos = [{ item: 'A', valor: 123456 }, { item: 'B', valor: 10 }, { item: 'C', valor: null }];
  assert.equal(totalInvestimento(c), 123466);
});
test('recusa valor negativo ou quebrado, data inexistente, opção e seção fora da lista', () => {
  const ruim = (s, v) => assert.throws(() => limparSecao(s, v), { status: 400 }, JSON.stringify(v));
  ruim('recursos', { investimentos: [{ item: 'A', valor: -1 }] });
  ruim('recursos', { investimentos: [{ item: 'A', valor: 1.5 }] });
  ruim('recursos', { investimentos: 'x' });
  ruim('identificacao', { inicio: '2026-02-30' });
  ruim('identificacao', { prioridade: 'Altíssima' });
  ruim('identificacao', { patrocinador: 'Bia' });
  ruim('objetivos', { especificos: [{ a: 1 }] });
  ruim('contexto', { situacao: 'x'.repeat(10001) });
  ruim('entregaveis', { itens: [{ entregavel: 'x'.repeat(501) }] });
  ruim('entregaveis', { itens: Array.from({ length: 51 }, () => ({ entregavel: 'x' })) });
  ruim('nada', {});
  ruim('__proto__', {});
});
test('descarta campo desconhecido, item vazio e linha toda vazia', () => {
  assert.deepEqual(limparSecao('objetivos', { geral: ' G ', especificos: [' a ', '', '  '], hack: 1 }), { geral: 'G', especificos: ['a'] });
  assert.deepEqual(limparSecao('entregaveis', { itens: [{ entregavel: '', descricao: ' ' }, { entregavel: 'E', x: 1 }] }),
    { itens: [{ entregavel: 'E', descricao: '', aceite: '' }] });
});
test('pendências: até 3 olha só o mínimo das seções 1 a 3; até 11 olha tudo', () => {
  assert.deepEqual(campos(pendencias(inicial(base), 3)), ['identificacao.patrocinador', 'identificacao.gestor', 'contexto.justificativa',
    'objetivos.geral', 'objetivos.especificos']);
  assert.deepEqual(pendencias(completo(), 11), []);
  const c = completo();
  c.cronograma.etapas[2].data = null;
  c.escopo.fora = [];
  c.identificacao.inicio = null;
  assert.deepEqual(pendencias(c, 3), []);
  assert.deepEqual(campos(pendencias(c, 11)), ['identificacao.inicio', 'escopo.fora', 'cronograma.etapas']);
});
test('valor zero é aceito; valor em branco é pendência', () => {
  const c = completo();
  c.recursos.investimentos[0].valor = 0;
  assert.deepEqual(pendencias(c, 11), []);
  c.recursos.investimentos[0].valor = null;
  assert.deepEqual(campos(pendencias(c, 11)), ['recursos.investimentos']);
});
test('conclusão antes do início é pendência', () => {
  const c = completo();
  c.identificacao.conclusao = '2026-01-01';
  assert.deepEqual(campos(pendencias(c, 11)), ['identificacao.conclusao']);
});
test('código e versão', () => {
  assert.equal(codigo(7), 'TAP-TI-007');
  assert.equal(codigo(1234), 'TAP-TI-1234');
  assert.equal(rotuloVersao(0), '1.0');
  assert.equal(rotuloVersao(12), '1.12');
});
