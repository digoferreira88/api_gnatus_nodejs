const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const V = require('../services/cobrancaVendas');
const Filtros = require('../services/cobrancaFatInadFiltros');

const fakeProtheus = (rows = []) => {
  const chamadas = [];
  return { chamadas, connectAndQuery: async (sql, params) => { chamadas.push({ sql, params }); return rows; } };
};

test('base=vendas liga a visão; ausente ou outro valor mantém faturamento', () => {
  assert.strictEqual(V.ehVendas({ base: 'vendas' }), true);
  assert.strictEqual(V.ehVendas({}), false);
  assert.strictEqual(V.ehVendas({ base: 'faturamento' }), false);
});

test('mesmos CFOPs do Relatório de Vendas', () => {
  const src = fs.readFileSync(path.join(__dirname, '../resources/vendas/vendas.relatorio-vendas.js'), 'utf8');
  const bloco = src.match(/const CFOPS = \[([\s\S]*?)\]/)[1];
  assert.deepStrictEqual([...V.CFOPS].sort(), bloco.match(/\d{4}/g).sort());
});

test('vendas: por emissão do pedido, sem bloqueados e sem RED, agrupável por mês', async () => {
  const P = fakeProtheus([{ chave: '202612 ', total: '10.5' }]);
  const r = await V.vendas(P, { ini: '20261201', fim: '20261231', grupo: 'mes' });
  assert.deepStrictEqual(r, [{ chave: '202612', total: 10.5 }]);
  const { sql, params } = P.chamadas[0];
  assert.match(sql, /sc5\.C5_EMISSAO BETWEEN @ini AND @fim/);
  assert.match(sql, /C6_BLQ = ' '/);
  assert.match(sql, /<> 'RED'/);
  assert.match(sql, /GROUP BY LEFT\(sc5\.C5_EMISSAO, 6\)/);
  assert.strictEqual(params.ini, '20261201');
});

test('títulos: data do pedido, com a emissão do título quando não há pedido', async () => {
  const P = fakeProtheus([{ em_aberto: 5, inadimplente: 2, qt_inadimplente: 1 }]);
  const r = await V.titulos(P, { ini: '20261201', fim: '20261231' });
  assert.deepStrictEqual(r, [{ chave: '', emAberto: 5, inadimplente: 2, qtInadimplente: 1 }]);
  assert.match(P.chamadas[0].sql, /ELSE se1\.E1_EMISSAO END\) BETWEEN @ini AND @fim/);
  assert.strictEqual(V.dataPedidoOuTitulo('20261105', '20261210'), '20261105');
  assert.strictEqual(V.dataPedidoOuTitulo('', '20261210'), '20261210');
});

test('filtros da tela valem para a base de vendas pelo cliente do pedido', async () => {
  const Pg = { connectAndQuery: async () => [{ cliente_cod: '000123' }] };
  const fi = await Filtros.montar({ Pg }, { cliente: 'x', uf: 'SP', formaPgto: '4', carteira: 'NORMAL' });
  assert.match(fi.vendaWhere, /sc5\.C5_CLIENTE/);
  assert.match(fi.vendaWhere, /sc5\.C5_FORMAPG/);
  assert.doesNotMatch(fi.vendaWhere, /sf2\./);
  const vazio = await Filtros.montar({ Pg }, {});
  assert.strictEqual(vazio.vendaWhere, '');
});
