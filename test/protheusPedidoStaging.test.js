// Staging MURO.dbo.SZ6010 por loja (services/protheusPedidoStaging.js): faixa de
// Z6_IDPORTAL de cada loja, recusa de número que invadiria a outra faixa, conferência de
// produtos na SB1 e CEP do cliente. Protheus falso: nada conecta. Rodar:  npm test

const test = require('node:test');
const assert = require('node:assert/strict');
const S = require('../services/protheusPedidoStaging');
const { stagingComMemoria } = require('./apoio/lojaFalsa');

function protheusFalso(mapa) {
  const chamadas = [];
  return {
    chamadas,
    connectAndQuery: async (sql, params) => {
      chamadas.push({ sql, params });
      const chave = Object.keys(mapa).find((k) => sql.includes(k));
      return chave ? mapa[chave] : [];
    }
  };
}

const pedidoOk = {
  loja: 'b2b', orderNumber: 1001, cnpj: '11222333000181', clienteErp: '', condPag: '000', formaPag: '2',
  tabelaPreco: '007', transportadora: 'FOB', frete: 0, itens: [{ produto: '008273', quantidade: 1, preco: 100 }]
};

test('faixa por loja', () => {
  assert.equal(S.idStaging(1001), 501001);
  assert.equal(S.numeroDoPedido(701001), null);                       // faixa do CIOSP
  assert.deepEqual(S.numeroDoPedido(501001), { loja: 'b2b', numero: 1001 });
  assert.equal(S.numeroDoPedido(104434), null);
});

test('número que invadiria a faixa do CIOSP é recusado', () => {
  const erros = S.validar({ ...pedidoOk, loja: 'b2b', orderNumber: 200000 });
  assert.ok(erros.includes('número do pedido 200000 fora da faixa da loja (máximo 199999)'), erros.join(' / '));
  assert.deepEqual(S.validar({ ...pedidoOk, orderNumber: 199999 }), []);
});

test('a B2C não passa pela staging, e loja desconhecida é recusada', () => {
  assert.ok(S.validar({ ...pedidoOk, loja: 'b2c' }).includes('loja desconhecida: b2c'));
  assert.ok(S.validar({ ...pedidoOk, loja: 'b2x' }).includes('loja desconhecida: b2x'));
});

const tresItens = { ...pedidoOk, orderNumber: 1001, frete: 12.5, itens: [
  { produto: '008273', quantidade: 1, preco: 100 },
  { produto: '005519', quantidade: 2, preco: 49.9 },
  { produto: '008420', quantidade: 3, preco: 10 }] };

test('enviar grava com o id 500000 + n', async () => {
  const P = stagingComMemoria();
  const r = await S.enviar(P, pedidoOk);
  assert.deepEqual(P.tab.map((l) => l.id), [501001]);
  assert.deepEqual([r.jaExistia, r.linhas], [false, 1]);
});

// A rotina do Protheus lê a staging a qualquer momento: uma linha por comando deixaria o
// pedido pela metade se ela passasse (ou a conexão caísse) no meio.
test('pedido de vários itens entra inteiro num comando só', async () => {
  const P = stagingComMemoria();
  const r = await S.enviar(P, tresItens);
  assert.equal(P.inserts.length, 1);
  assert.deepEqual(P.tab.map((l) => [l.produto, l.qtd, l.preco, l.frete]),
    [['008273', 1, 100, 12.5], ['005519', 2, 49.9, 12.5], ['008420', 3, 10, 12.5]]);
  assert.equal(r.linhas, 3);
});

test('comando repetido pela reconexão não duplica as linhas', async () => {
  const P = stagingComMemoria({ quedas: 1 });
  const r = await S.enviar(P, tresItens);
  assert.equal(P.tab.length, 3);
  assert.equal(r.linhas, 3);
});

test('pedido que já está inteiro na staging não é gravado de novo', async () => {
  const P = stagingComMemoria();
  await S.enviar(P, tresItens);
  const r = await S.enviar(P, tresItens);
  assert.deepEqual([r.jaExistia, r.linhas, P.tab.length], [true, 3, 3]);
});

test('linhas na staging em número diferente do pedido é erro, não "já enviado"', async () => {
  const P = stagingComMemoria({ linhas: [{ id: 501001, produto: '008273', qtd: 1, preco: 100, num: '' }] });
  await assert.rejects(S.enviar(P, tresItens),
    /a staging tem 1 linha\(s\) do pedido 1001 e o pedido tem 3: conferir a SZ6010 \(Z6_IDPORTAL 501001\)/);
  assert.equal(P.tab.length, 1);
});

test('gravação que não deixou todas as linhas é erro', async () => {
  const P = stagingComMemoria();
  const original = P.connectAndQuery;
  P.connectAndQuery = async (sql, p) => (/INSERT/.test(sql) ? [] : original(sql, p));
  await assert.rejects(S.enviar(P, tresItens), /a staging tem 0 linha\(s\)/);
});
test('lerRetorno e jaEnviado olham a faixa da loja', async () => {
  const P = protheusFalso({ 'COUNT(*)': [{ n: 0, linhas: 0, com_numero: 0, pedido: '' }] });
  await S.jaEnviado(P, 1001, 'b2b');
  await S.lerRetorno(P, 1001);
  assert.deepEqual(P.chamadas.map((c) => c.params.id), [501001, 501001]);
});

test('conferirProdutos separa inexistente e bloqueado, e traz o que a TES precisa', async () => {
  const P = protheusFalso({ SB1010: [{ cod: '008273', bloq: '2', descricao: 'CHICOTE ', tipo: 'MR', ipi: 0, origem: '0' }, { cod: '005519', bloq: '1' }] });
  const r = await S.conferirProdutos(P, ['008273', '005519', '005519-BOMBA']);
  assert.deepEqual([r.faltando, r.bloqueados], [['005519-BOMBA'], ['005519']]);
  assert.deepEqual(r.dados['008273'], { codigo: '008273', descricao: 'CHICOTE', tipo: 'MR', ipi: 0, origem: '0' });
});

test('conferirProdutos sem códigos não consulta', async () => {
  const P = protheusFalso({});
  assert.deepEqual(await S.conferirProdutos(P, []), { faltando: [], bloqueados: [], dados: {} });
  assert.equal(P.chamadas.length, 0);
});

test('resolverCliente devolve o CEP em dígitos e o que a TES precisa', async () => {
  const P = protheusFalso({ SA1010: [{ cod: '012345', loja: '01', nome: 'X', bloqueado: '2', uf: 'SP', cep: '14780-000', contrib: '1', suframa: ' ' }] });
  const c = await S.resolverCliente(P, '52998224725');
  assert.equal(c.cep, '14780000');
  assert.equal(c.codigo, '012345');
  assert.deepEqual([c.contribuinte, c.suframa], [true, '']);
});
