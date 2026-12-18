// Staging MURO.dbo.SZ6010 por loja (services/protheusPedidoStaging.js): faixa de
// Z6_IDPORTAL de cada loja, recusa de número que invadiria a outra faixa, conferência de
// produtos na SB1 e CEP do cliente. Protheus falso: nada conecta. Rodar:  npm test

const test = require('node:test');
const assert = require('node:assert/strict');
const S = require('../services/protheusPedidoStaging');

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
  assert.equal(S.idStaging(1001, 'b2c'), 701001);
  assert.equal(S.idStaging(1001), 501001);
  assert.deepEqual(S.numeroDoPedido(701001), { loja: 'b2c', numero: 1001 });
  assert.deepEqual(S.numeroDoPedido(501001), { loja: 'b2b', numero: 1001 });
  assert.equal(S.numeroDoPedido(104434), null);
});

test('número que invadiria a faixa da outra loja é recusado', () => {
  const erros = S.validar({ ...pedidoOk, loja: 'b2b', orderNumber: 200000 });
  assert.ok(erros.includes('número do pedido 200000 fora da faixa da loja (máximo 199999)'), erros.join(' / '));
  assert.deepEqual(S.validar({ ...pedidoOk, orderNumber: 199999 }), []);
});

test('loja desconhecida é recusada', () => {
  assert.ok(S.validar({ ...pedidoOk, loja: 'b2x' }).includes('loja desconhecida: b2x'));
});

test('enviar da B2C grava com o id 700000 + n', async () => {
  const P = protheusFalso({ 'COUNT(*)': [{ n: 0, pedido: '' }] });
  const r = await S.enviar(P, { ...pedidoOk, loja: 'b2c', orderNumber: 1001 });
  const inserts = P.chamadas.filter((c) => /INSERT INTO MURO\.dbo\.SZ6010/.test(c.sql));
  assert.equal(inserts.length, 1);
  assert.equal(inserts[0].params.id, 701001);
  assert.equal(P.chamadas[0].params.id, 701001);      // a checagem de "já enviado" olha a faixa certa
  assert.equal(r.linhas, 1);
});

test('lerRetorno e jaEnviado olham a faixa da loja', async () => {
  const P = protheusFalso({ 'COUNT(*)': [{ n: 0, linhas: 0, com_numero: 0, pedido: '' }] });
  await S.jaEnviado(P, 1001, 'b2c');
  await S.lerRetorno(P, 1001, 'b2c');
  await S.lerRetorno(P, 1001);
  assert.deepEqual(P.chamadas.map((c) => c.params.id), [701001, 701001, 501001]);
});

test('conferirProdutos separa inexistente e bloqueado', async () => {
  const P = protheusFalso({ SB1010: [{ cod: '008273', bloq: '2' }, { cod: '005519', bloq: '1' }] });
  assert.deepEqual(await S.conferirProdutos(P, ['008273', '005519', '005519-BOMBA']),
    { faltando: ['005519-BOMBA'], bloqueados: ['005519'] });
});

test('conferirProdutos sem códigos não consulta', async () => {
  const P = protheusFalso({});
  assert.deepEqual(await S.conferirProdutos(P, []), { faltando: [], bloqueados: [] });
  assert.equal(P.chamadas.length, 0);
});

test('resolverCliente devolve o CEP do cadastro em dígitos', async () => {
  const P = protheusFalso({ SA1010: [{ cod: '012345', loja: '01', nome: 'X', bloqueado: '2', uf: 'SP', cep: '14780-000' }] });
  const c = await S.resolverCliente(P, '52998224725');
  assert.equal(c.cep, '14780000');
  assert.equal(c.codigo, '012345');
});
