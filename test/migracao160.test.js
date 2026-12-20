// A migration 160 troca as colunas do cadastro avulso (REST de cliente, que não vai existir)
// pelas do envio da B2C pelo PedidoVenda/incluir. Roda como postgres em produção: idempotente.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const sql = fs.readFileSync(path.join(__dirname, '../database/postgres/160-shopify-envio-pedido-venda.sql'), 'utf8');

test('migration 160 cria as colunas da tentativa de envio', () => {
  for (const col of ['envio_em TIMESTAMPTZ', 'envio_resultado TEXT', 'envio_total NUMERIC(14,2)']) assert.ok(sql.includes(`ADD COLUMN IF NOT EXISTS ${col}`), col);
});

test('migration 160 tira as colunas do cadastro avulso, que nenhum código usa mais', () => {
  const pastas = ['services', 'resources/integracao'].map((p) => path.join(__dirname, '..', p));
  const codigo = pastas.flatMap((p) => fs.readdirSync(p).filter((f) => /shopify/i.test(f)).map((f) => fs.readFileSync(path.join(p, f), 'utf8'))).join('\n');
  for (const col of ['cadastro_tentativas', 'cadastro_erro', 'cadastro_simulado_em']) {
    assert.ok(sql.includes(`DROP COLUMN IF EXISTS ${col}`), col);
    assert.ok(!codigo.includes(col), col);
  }
});
