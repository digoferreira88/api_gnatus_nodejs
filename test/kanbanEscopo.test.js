// Escopo do gerente regional no Kanban de Pedidos (services/kanbanEscopo.js):
// BU do gerente E (UF do cliente na região dele OU venda dele). Na dúvida, nega.
const test = require('node:test');
const assert = require('node:assert/strict');
const E = require('../services/kanbanEscopo');

const carlos = { ufs: ['SP'], bus: ['REP', 'FRE', 'COA', 'FSH', 'FEX'], vendedores: ['000066'] };
const vazio = { ufs: [], bus: [], vendedores: [] };
const p = (uf, buCod, vend) => ({ uf, buCod, vend });

test('vê o pedido da região, mesmo vendido por outro', () => assert.equal(E.dentroDoEscopo(p('SP', 'COA', '8350'), carlos), true));
test('vê a própria venda fora da região', () => assert.equal(E.dentroDoEscopo(p('BA', 'REP', '000066'), carlos), true));
test('não vê pedido de outra região e outro vendedor', () => assert.equal(E.dentroDoEscopo(p('BA', 'REP', '000018'), carlos), false));
test('BU fora da lista não aparece nem sendo venda própria na região', () => assert.equal(E.dentroDoEscopo(p('SP', 'COV', '000066'), carlos), false));
test('espaços do Protheus não atrapalham', () => assert.equal(E.dentroDoEscopo(p('SP ', 'COA ', ''), carlos), true));
test('cadastro vazio nega tudo, inclusive pedido sem UF, BU e vendedor', () => {
  assert.equal(E.dentroDoEscopo(p('', '', ''), vazio), false);
  assert.equal(E.dentroDoEscopo(p('', 'REP', ''), { ...vazio, bus: ['REP'] }), false);
});
test('null é a visão completa', () => assert.equal(E.dentroDoEscopo(p('SP', 'COV', ''), null), true));
test('vendedor 0100 não é o 100', () => assert.equal(E.dentroDoEscopo(p('SP', 'REP', '100'), { ...vazio, bus: ['REP'], vendedores: ['0100'] }), false));

test('cadastro: tira espaços e repetições e mantém os dois códigos do Roberto', () => {
  assert.deepEqual(E.normalizarCadastro({ ufs: ['rj', 'ES', 'RJ'], bus: [' rep '], vendedores: ['0101', '1322'] }),
    { ufs: ['RJ', 'ES'], bus: ['REP'], vendedores: ['0101', '1322'] });
});
test('cadastro: recusa UF inexistente e código inválido', () => {
  assert.throws(() => E.normalizarCadastro({ ufs: ['XX'] }), { status: 400 });
  assert.throws(() => E.normalizarCadastro({ vendedores: ["1' OR"] }), { status: 400 });
  assert.throws(() => E.normalizarCadastro({ bus: 'REP' }), { status: 400 });
});
test('as 27 UFs existem', () => assert.equal(new Set(E.UFS).size, 27));

const appCom = (perms, linhas = []) => ({ services: { Pg: {
  connectAndQuery: async (sql) => (/tab_intranet_usr_permissoes/.test(sql) ? perms.map(id_permissao => ({ id_permissao })) : linhas)
} } });
test('visão completa (0, 6004, 6005) prevalece sobre a regional', async () => {
  for (const perms of [[0], [6004, 6006], [6005, 6006]]) assert.equal(await E.escopoDoUsuario(appCom(perms), 1), null);
});
test('regional sem cadastro recebe escopo vazio, nunca a visão completa', async () => {
  assert.deepEqual(await E.escopoDoUsuario(appCom([6006]), 1), vazio);
});
test('regional com cadastro', async () => {
  const linha = { ufs: 'RJ,ES', bus: 'REP', vendedores: '0101,1322' };
  assert.deepEqual(await E.escopoDoUsuario(appCom([6006], [linha]), 1), { ufs: ['RJ', 'ES'], bus: ['REP'], vendedores: ['0101', '1322'] });
});
test('falha do banco não vira visão completa', async () => {
  await assert.rejects(E.escopoDoUsuario({ services: { Pg: { connectAndQuery: async () => { throw new Error('fora'); } } } }, 1));
});
