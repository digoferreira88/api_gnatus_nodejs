// O recorte do gerente regional vale para a lista (cards, totais, filtros, busca) e
// para o detalhe, sem contaminar o cache do período, que é de todos.
const test = require('node:test');
const assert = require('node:assert/strict');
const K = require('../services/kanbanPedidos');

const PEDIDOS = [
  { num: '000001', uf: 'RJ', buCod: 'REP', vend: '0101', cliNome: 'ALFA RJ' },   // região e venda dele
  { num: '000002', uf: 'SP', buCod: 'REP', vend: '1322', cliNome: 'BETA SP' },   // venda dele fora da região
  { num: '000003', uf: 'SP', buCod: 'REP', vend: '000066', cliNome: 'GAMA SP' }, // de outro
  { num: '000004', uf: 'RJ', buCod: 'COV', vend: '0101', cliNome: 'DELTA RJ' }   // BU fora
];
const roberto = { ufs: ['RJ', 'ES'], bus: ['REP'], vendedores: ['0101', '1322'] };
const vazio = { ufs: [], bus: [], vendedores: [] };
const EMISSAO = '20261201';

const app = (blq = '', PEDIDOS_ = PEDIDOS) => ({ services: {
  Pg: { connectAndQuery: async (sql) => {
    if (/tab_kanban_pedido_sla/.test(sql)) return [{ etapa: 'comercial', nome: 'Liberação comercial', ordem: 1, sla_horas: 24 }];
    return [];
  } },
  Protheus: { connectAndQuery: async (sql, params) => {
    if (params.rdesde) return [];
    const lista = PEDIDOS_.filter(x => !params.num || x.num === params.num);
    if (/I_N_S_D_T_ ins/.test(sql)) return lista.map(x => ({ ...x, emissao: EMISSAO, cli: x.cli || x.num, loja: '01', vendNome: `VEND ${x.vend}`, buNome: `BU ${x.buCod}` }));
    if (/FROM pedidos_estatus pe/.test(sql)) return lista.map(x => ({ num: x.num, item: '01', cod: x.nf ? 99 : 10, qtdVen: 1, qtdEnt: x.nf ? 1 : 0, valor: 100, blq, entreg: EMISSAO }));
    if (/faturamento_expedicao fe/.test(sql)) return lista.filter(x => x.nf).map(x => ({ num: x.num, serie: '1', emissao: EMISSAO, hora: '10:00', ...x.nf }));
    return [];
  } }
} });
const PERIODO = { ini: '2026-12-01', fim: '2026-12-02' };
const nums = (r) => r.etapas.flatMap(e => e.cards.map(c => c.num)).sort();

test('recortar não mexe na lista do cache', () => {
  const lista = PEDIDOS.map(x => ({ num: x.num, buCod: x.buCod, cliente: { uf: x.uf }, vendedor: { cod: x.vend } }));
  assert.deepEqual(K.recortar(lista, roberto).map(x => x.num), ['000001', '000002']);
  assert.equal(K.recortar(lista, vazio).length, 0);
  assert.equal(K.recortar(lista, null).length, 4);
  assert.equal(lista.length, 4);
});

test('lista: cards, totais e opções de filtro só do gerente; o próximo usuário vê tudo', async () => {
  K.limparCache();
  const a = app();
  const r = await K.montarKanban(a, PERIODO, roberto);
  assert.deepEqual(nums(r), ['000001', '000002']);
  assert.equal(r.kpis.total, 2);
  assert.deepEqual(r.opcoes.vendedores.map(v => v.cod).sort(), ['0101', '1322']);
  assert.deepEqual(r.opcoes.equipes, ['BU REP']);
  assert.deepEqual(r.escopo, { ...roberto, vazio: false });

  const completo = await K.montarKanban(a, PERIODO);
  assert.equal(completo.kpis.total, 4);
  assert.equal(completo.escopo, null);
});

test('buscar ou exportar não traz pedido alheio', async () => {
  K.limparCache();
  const a = app();
  assert.deepEqual(nums(await K.montarKanban(a, { ...PERIODO, busca: '3' }, roberto)), []);
  assert.deepEqual(nums(await K.montarKanban(a, { ...PERIODO, busca: 'GAMA' }, roberto)), []);
  assert.deepEqual(nums(await K.montarKanban(a, { ...PERIODO, vendedor: '000066', exportar: '1' }, roberto)), []);
});

test('sem cadastro: nenhum pedido e aviso de escopo vazio', async () => {
  K.limparCache();
  const r = await K.montarKanban(app(), PERIODO, vazio);
  assert.equal(r.kpis.total, 0);
  assert.equal(r.escopo.vazio, true);
  const soRegiao = await K.montarKanban(app(), PERIODO, { ...vazio, ufs: ['RJ'] });
  assert.equal(soRegiao.escopo.vazio, true); // sem BU também não vê nada
});

test('detalhe: abre o que é dele; o alheio é igual a inexistente', async () => {
  assert.equal((await K.detalharPedido(app(), '2', roberto)).num, '000002');
  assert.equal(await K.detalharPedido(app(), '3', roberto), null);
  assert.equal(await K.detalharPedido(app(), '4', roberto), null);
  assert.equal(await K.detalharPedido(app(), '9', roberto), null);
  assert.equal((await K.detalharPedido(app(), '3')).num, '000003');
});

test('detalhe de cancelado: só a visão completa fica sabendo', async () => {
  assert.equal((await K.detalharPedido(app('R'), '3')).cancelado, true);
  assert.equal(await K.detalharPedido(app('R'), '3', roberto), null);
});

// Entrega futura: a remessa fica dentro do card da venda, mas só para quem vê a venda.
const entregaFutura = (buVenda) => [
  { num: '000010', uf: 'RJ', buCod: buVenda, vend: '000066', cli: 'C1', cliNome: 'EF RJ', nf: { doc: '000500', ef: 1, rem: 0, fisica: 0 } },
  { num: '000011', uf: 'RJ', buCod: 'REP', vend: '0101', cli: 'C1', cliNome: 'EF RJ', mennota: 'REMESSA DE ENTREGA REFERENTE A NF 000500', nf: { doc: '000501', ef: 0, rem: 1, fisica: 1 } }
];
test('remessa do gerente aparece quando a venda ligada está fora do escopo dele', async () => {
  K.limparCache();
  const a = app('', entregaFutura('COV'));
  assert.deepEqual(nums(await K.montarKanban(a, PERIODO, roberto)), ['000011']);
  assert.deepEqual(nums(await K.montarKanban(a, PERIODO)), ['000010']);
});
test('remessa segue dentro do card quando o gerente vê a venda', async () => {
  K.limparCache();
  assert.deepEqual(nums(await K.montarKanban(app('', entregaFutura('REP')), PERIODO, roberto)), ['000010']);
});
test('remessa de venda de BU fora do painel continua fora para todos', async () => {
  K.limparCache();
  const dados = entregaFutura('FGA').map(x => ({ ...x }));
  const a = app('', dados);
  const original = a.services.Protheus.connectAndQuery;
  a.services.Protheus.connectAndQuery = async (sql, p) => (await original(sql, p)).map(r => (r.buCod === 'FGA' ? { ...r, buNome: 'FUTURO GARANTIDO ATACADO' } : r));
  assert.deepEqual(nums(await K.montarKanban(a, PERIODO, roberto)), []);
  assert.deepEqual(nums(await K.montarKanban(a, PERIODO)), []);
});
