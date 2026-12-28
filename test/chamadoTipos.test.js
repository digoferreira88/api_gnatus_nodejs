// Catálogo dos chamados de TI (services/chamadoTipos.js): perguntas por tipo e validação.
const test = require('node:test');
const assert = require('node:assert/strict');
const { TIPOS, CHECKLIST, validarRespostas } = require('../services/chamadoTipos');

test('são 15 tipos', () => assert.equal(Object.keys(TIPOS).length, 15));
test('Projeto não tem prazo padrão; os demais têm 15 dias', () => {
  assert.equal(TIPOS.PROJETO.dias, null);
  for (const [c, t] of Object.entries(TIPOS)) if (c !== 'PROJETO') assert.equal(t.dias, 15, c);
});
test('Acesso ao Protheus pede de quem copiar o perfil', () => {
  assert.throws(() => validarRespostas('ACESSO', { sistemas: ['Protheus'] }), { status: 400 });
  assert.deepEqual(validarRespostas('ACESSO', { sistemas: ['Protheus'], copiar_protheus: ' Ana ' }),
    { sistemas: ['Protheus'], copiar_protheus: 'Ana' });
});
test('pergunta que não se aplica e campo desconhecido são descartados', () =>
  assert.deepEqual(validarRespostas('ACESSO', { sistemas: ['VPN'], copiar_protheus: 'Ana', x: 1 }), { sistemas: ['VPN'] }));
test('em Acesso o sistema é obrigatório; em Chegada é opcional', () => {
  assert.throws(() => validarRespostas('ACESSO', {}), { status: 400 });
  const chegada = { colaborador: 'Bia', data_inicio: '2027-02-01', setor_colaborador: 'Fiscal', lider: 'Ana' };
  assert.deepEqual(validarRespostas('CHEGADA', chegada), chegada);
});
test('recusa opção fora da lista, data inexistente, tipo inexistente e texto no lugar de lista', () => {
  assert.throws(() => validarRespostas('INTERNET', { problema: 'Outra coisa' }), { status: 400 });
  assert.throws(() => validarRespostas('DESLIGAMENTO', { colaborador: 'Bia', ultimo_dia: '2026-02-30', lider: 'Ana' }), { status: 400 });
  assert.throws(() => validarRespostas('constructor', {}), { status: 400 });
  assert.throws(() => validarRespostas('ACESSO', { sistemas: 'VPN' }), { status: 400 });
});
test('Outros pede a descrição', () => {
  assert.throws(() => validarRespostas('COMPRA_EQUIPAMENTO', { equipamentos: ['Outros'] }), { status: 400 });
  assert.equal(validarRespostas('COMPRA_EQUIPAMENTO', { equipamentos: ['Outros'], outros_equipamentos: 'Webcam' }).outros_equipamentos, 'Webcam');
});
test('Chegada e Desligamento tiram o prazo da data informada', () => {
  assert.equal(TIPOS.CHEGADA.prazoDoCampo, 'data_inicio');
  assert.equal(TIPOS.DESLIGAMENTO.prazoDoCampo, 'ultimo_dia');
});
test('checklist da TI só em Chegada, Desligamento e Acesso', () => {
  assert.deepEqual(Object.keys(TIPOS).filter(c => TIPOS[c].checklist).sort(), ['ACESSO', 'CHEGADA', 'DESLIGAMENTO']);
  assert.equal(CHECKLIST.length, 7);
});
test('toda condição aponta para um campo de lista do mesmo tipo, com opção que existe', () => {
  for (const [c, t] of Object.entries(TIPOS)) for (const f of t.campos.filter(x => x.quando)) {
    const pai = t.campos.find(x => x.id === f.quando.campo);
    assert.ok(pai && pai.opcoes.includes(f.quando.tem), `${c}.${f.id}`);
  }
});
