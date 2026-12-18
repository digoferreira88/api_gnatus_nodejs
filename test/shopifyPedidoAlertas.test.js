// Alertas da fila de pedidos da Shopify (services/shopifyPedidoAlertas.js): horas úteis
// em horário de Brasília (a VPS roda em UTC), seleção de travado/parado/cancelado uma vez
// só, e um e-mail por rodada. Pg e envio falsos. Rodar:  npm test

const test = require('node:test');
const assert = require('node:assert/strict');
const A = require('../services/shopifyPedidoAlertas');

test('horas úteis atravessam o fim de semana', () => {
  assert.equal(A.horasUteis(new Date('2026-12-18T20:00:00Z'), new Date('2026-12-21T12:00:00Z')), 2);   // sex 17h → seg 9h (Brasília)
});

test('horas úteis no mesmo dia e fora do expediente', () => {
  assert.equal(A.horasUteis(new Date('2026-12-17T12:00:00Z'), new Date('2026-12-17T16:00:00Z')), 4);   // qui 9h → 13h
  assert.equal(A.horasUteis(new Date('2026-12-17T09:00:00Z'), new Date('2026-12-17T12:30:00Z')), 1.5); // qui 6h → 9h30
  assert.equal(A.horasUteis(new Date('2026-12-19T13:00:00Z'), new Date('2026-12-20T20:00:00Z')), 0);   // sáb → dom
  assert.equal(A.horasUteis(new Date('2026-12-17T16:00:00Z'), new Date('2026-12-17T12:00:00Z')), 0);   // fim antes do início
});

const agora = new Date('2026-12-17T20:00:00Z');                                                        // qui 17h
const linhas = [
  { loja: 'b2c', order_number: 1, status: 'enviado', pedido_erp: null, enviado_em: '2026-12-17T17:30:00Z', alertas: {} },
  { loja: 'b2c', order_number: 2, status: 'aguardando_cadastro', motivo: 'cliente não cadastrado no Protheus', status_desde: '2026-12-17T12:00:00Z', alertas: {} },
  { loja: 'b2b', order_number: 3, status: 'confirmado', pedido_erp: '098765', cancelado_loja_em: '2026-12-17T19:00:00Z', alertas: {} },
  { loja: 'b2c', order_number: 4, status: 'bloqueado', status_desde: '2026-12-17T12:00:00Z', alertas: { parado: '2026-12-17T18:00:00Z' } },
  { loja: 'b2c', order_number: 5, status: 'bloqueado', status_desde: '2026-12-17T18:00:00Z', alertas: {} },
  { loja: 'b2c', order_number: 6, status: 'enviado', pedido_erp: null, enviado_em: '2026-12-17T19:00:00Z', alertas: '{}' }
];

test('seleciona travado, parado e cancelado uma vez só', () => {
  const r = A.selecionar(linhas, agora);
  assert.deepEqual(r.map((x) => [x.loja, x.numero, x.tipo]), [['b2c', 1, 'travado'], ['b2c', 2, 'parado'], ['b2b', 3, 'cancelado']]);
  assert.equal(r[1].texto, 'B2C #2 — parado há 8,0 h úteis em aguardando_cadastro: cliente não cadastrado no Protheus');
  assert.equal(r[2].texto, 'B2B #3 — cancelado ou reembolsado na loja depois de ir ao ERP (pedido 098765): cancelar ou ajustar no Protheus');
});

function pgCom(rows) {
  const chamadas = [];
  return { chamadas, connectAndQuery: async (sql, params = {}) => { chamadas.push({ sql, params }); return /^\s*SELECT/.test(sql) ? rows : []; } };
}

test('sem destinatário não envia nem marca', async () => {
  const Pg = pgCom(linhas);
  const r = await A.enviarPendentes({ Pg }, { emails: '', agora, enviar: () => assert.fail('enviou') });
  assert.equal(r.enviados, 0);
  assert.equal(Pg.chamadas.filter((c) => /UPDATE/.test(c.sql)).length, 0);
});

test('com destinatários envia um e-mail e marca os avisados', async () => {
  const Pg = pgCom(linhas);
  const enviados = [];
  const r = await A.enviarPendentes({ Pg }, { emails: 'a@exemplo.com, b@exemplo.com', agora, enviar: async (m) => { enviados.push(m); } });
  assert.equal(r.enviados, 3);
  assert.equal(enviados.length, 1);
  assert.equal(enviados[0].to, 'a@exemplo.com, b@exemplo.com');
  assert.equal(enviados[0].subject, '[Intranet] Pedidos da loja Shopify: 3 alerta(s)');
  const marcas = Pg.chamadas.filter((c) => /UPDATE tab_shopify_pedido/.test(c.sql));
  assert.deepEqual(marcas.map((c) => [c.params.loja, c.params.n, c.params.tipo]), [['b2c', 1, 'travado'], ['b2c', 2, 'parado'], ['b2b', 3, 'cancelado']]);
  assert.match(marcas[0].sql, /WHERE loja = @loja AND order_number = @n/);
});

test('nada a avisar não envia', async () => {
  const r = await A.enviarPendentes({ Pg: pgCom([linhas[4]]) }, { emails: 'a@exemplo.com', agora, enviar: () => assert.fail('enviou') });
  assert.equal(r.enviados, 0);
});

test('aprovado que não consegue ser enviado também avisa', () => {
  const base = { loja: 'b2c', status: 'aprovado', status_desde: '2026-12-17T12:00:00Z', alertas: {} };
  const r = A.selecionar([
    { ...base, order_number: 7, motivo: 'pagamento confirmado', erro: 'produto X bloqueado no Protheus' },
    { ...base, order_number: 8, erro: null },                                              // só esperando (ou simulando)
    { ...base, order_number: 9, erro: 'y', status_desde: '2026-12-17T19:00:00Z' }          // 1 h útil: ainda não
  ], agora);
  assert.deepEqual(r.map((x) => [x.numero, x.tipo]), [[7, 'parado']]);
  assert.equal(r[0].texto, 'B2C #7 — parado há 8,0 h úteis em aprovado: produto X bloqueado no Protheus');
});

test('pedido que entrou pela metade no Protheus avisa na hora, uma vez', () => {
  const p = { loja: 'b2c', order_number: 10, status: 'enviado', pedido_erp: '098765', enviado_em: '2026-12-17T19:50:00Z',
    erro: 'PARCIAL: 1 de 3 itens viraram o pedido 098765 — o resto ficou de fora', alertas: {} };
  const r = A.selecionar([p, { ...p, order_number: 11, alertas: { parcial: 'x' } }], agora);
  assert.deepEqual(r.map((x) => [x.numero, x.tipo]), [[10, 'parcial']]);
  assert.match(r[0].texto, /^B2C #10 — PARCIAL: 1 de 3 itens/);
});

// O pedido já está confirmado: sem o aviso, ninguém abriria a linha para ver.
test('total diferente no Protheus avisa uma vez', () => {
  const p = { loja: 'b2c', order_number: 12, status: 'confirmado', pedido_erp: '098765', erro: 'TOTAL: o pedido 098765 ficou com R$ 95.00', alertas: {} };
  const r = A.selecionar([p, { ...p, order_number: 13, alertas: { total: 'x' } }], agora);
  assert.deepEqual(r.map((x) => [x.numero, x.tipo, x.texto]), [[12, 'total', 'B2C #12 — TOTAL: o pedido 098765 ficou com R$ 95.00']]);
});

test('a consulta dos alertas alcança aprovado com erro e parcial', async () => {
  const Pg = pgCom([]);
  await A.enviarPendentes({ Pg }, { emails: 'a@exemplo.com', agora, enviar: () => assert.fail('enviou') });
  const sql = Pg.chamadas[0].sql;
  assert.match(sql, /status = 'aprovado' AND erro IS NOT NULL/);
  assert.match(sql, /erro LIKE 'PARCIAL:%'/);
  assert.match(sql, /SELECT[^;]*\berro\b[^;]*FROM/);
});

test('aviso de ciclo quebrado diz a loja, há quanto tempo e o erro', async () => {
  const enviados = [];
  const enviar = async (m) => { enviados.push(m); };
  const falha = { loja: 'b2c', rodadas: 3, erros: ['ler a loja: Shopify: HTTP 503'] };
  assert.equal(await A.avisarFalha(falha, { emails: 'a@exemplo.com', enviar }), true);
  assert.equal(enviados[0].subject, '[Intranet] Integração de pedidos da loja B2C com erro');
  assert.match(enviados[0].text, /3 rodadas seguidas/);
  assert.match(enviados[0].text, /- ler a loja: Shopify: HTTP 503/);
  assert.equal(await A.avisarFalha(falha, { emails: '', enviar }), false);
  assert.equal(enviados.length, 1);
});
