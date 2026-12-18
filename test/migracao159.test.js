// A migration 159 põe a loja (B2B/B2C) na chave do pedido da Shopify. Ela roda como
// postgres em produção e precisa ser idempotente: a troca de chave primária só pode
// acontecer uma vez, e a permissão nova não pode sobrescrever uma que já exista.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const sql = fs.readFileSync(path.join(__dirname, '../database/postgres/159-shopify-pedidos-loja.sql'), 'utf8');

test('migration 159 põe a loja na chave de forma idempotente', () => {
  assert.match(sql, /ADD COLUMN IF NOT EXISTS loja TEXT NOT NULL DEFAULT 'b2b'/);
  assert.match(sql, /PRIMARY KEY \(loja, order_number\)/);
  assert.match(sql, /DROP CONSTRAINT IF EXISTS tab_shopify_pedido_pkey/);
});

test('migration 159 cria as colunas do ciclo novo', () => {
  for (const col of ['motivo TEXT', 'status_desde TIMESTAMPTZ NOT NULL DEFAULT NOW()', 'cadastro JSONB',
    'cadastro_tentativas INTEGER NOT NULL DEFAULT 0', 'cadastro_erro TEXT', "alertas JSONB NOT NULL DEFAULT '{}'",
    'simulado_em TIMESTAMPTZ', 'cancelado_loja_em TIMESTAMPTZ', 'tag_erp_em TIMESTAMPTZ',
    'linhas_enviadas INTEGER', 'aprovado_foto JSONB', 'cadastro_simulado_em TIMESTAMPTZ']) {
    assert.ok(sql.includes(`ADD COLUMN IF NOT EXISTS ${col}`), col);
  }
  assert.match(sql, /ALTER TABLE tab_shopify_pedido_log ADD COLUMN IF NOT EXISTS loja TEXT NOT NULL DEFAULT 'b2b'/);
});

test('migration 159 cria a permissão 8010 sem sobrescrever', () => {
  assert.match(sql, /VALUES \(8010, 'Financeiro - Pedidos da loja: fila de cadastro \(somente leitura\)', 'Financeiro'\)\s*ON CONFLICT \(id_permissao\) DO NOTHING;/);
});

test('migration 159 dá acesso ao role intranet', () => {
  assert.match(sql, /GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE tab_shopify_pedido\s+TO intranet;/);
  assert.match(sql, /GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE tab_shopify_pedido_log TO intranet;/);
});
