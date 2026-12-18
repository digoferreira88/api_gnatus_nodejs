-- 159 — Pedido Shopify por LOJA (B2B e B2C) — 18/12/2026
--
-- A loja B2C ("Portal Gnatus B2C", ri01cu-za.myshopify.com) passa a mandar pedidos ao
-- Protheus pelo mesmo caminho da B2B (staging MURO.dbo.SZ6010). As duas lojas numeram
-- os pedidos a partir do #1001, então o número sozinho deixa de identificar o pedido:
-- a chave passa a ser (loja, order_number). Os registros que já existem são da B2B.
--
-- Na staging cada loja tem a sua faixa de Z6_IDPORTAL: B2B = 500000 + n,
-- B2C = 700000 + n (services/protheusPedidoStaging.js).
--
-- Estados (coluna status):
--   recebido            pix/cartão do site ainda não pago
--   bloqueado           impedimento de dado (motivo na coluna motivo)
--   aguardando_cadastro cliente da B2C fora da SA1: REST do Diego ou cadastro manual
--   aguardando_credito  boleto/financiamento/pagamento manual: decisão da perm 8006
--   aprovado            liberado, aguardando envio à staging
--   reprovado           recusado na análise
--   enviado             gravado na SZ6010, esperando o Z6_NUM
--   confirmado          Z6_NUM voltou
--   ignorado            não vai ao ERP (sem-integracao, cancelado, anterior ao corte)
--
-- Permissão nova:
--   8010 = Financeiro - Pedidos da loja: fila de cadastro (somente leitura). A equipe de
--          cadastro vê os pedidos parados por cliente fora da SA1 e os dados prontos
--          para cadastrar, sem ganhar a 8006 (fila de crédito).
--
-- Idempotente.

ALTER TABLE tab_shopify_pedido ADD COLUMN IF NOT EXISTS loja TEXT NOT NULL DEFAULT 'b2b';

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conname = 'ck_shopify_pedido_loja'
                    AND conrelid = 'tab_shopify_pedido'::regclass) THEN
    ALTER TABLE tab_shopify_pedido
      ADD CONSTRAINT ck_shopify_pedido_loja CHECK (loja IN ('b2b', 'b2c'));
  END IF;
END $$;

-- Troca a chave primária só se ela ainda for só order_number.
DO $$
DECLARE
  cols TEXT;
BEGIN
  SELECT string_agg(a.attname, ',' ORDER BY array_position(c.conkey, a.attnum))
    INTO cols
    FROM pg_constraint c
    JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY (c.conkey)
   WHERE c.conrelid = 'tab_shopify_pedido'::regclass AND c.contype = 'p';
  IF cols IS DISTINCT FROM 'loja,order_number' THEN
    ALTER TABLE tab_shopify_pedido DROP CONSTRAINT IF EXISTS tab_shopify_pedido_pkey;
    ALTER TABLE tab_shopify_pedido ADD CONSTRAINT tab_shopify_pedido_pkey PRIMARY KEY (loja, order_number);
  END IF;
END $$;

-- Por que o pedido está no estado atual (ignorado, bloqueado, aguardando_*).
-- A coluna erro continua sendo de falha de envio/conciliação.
ALTER TABLE tab_shopify_pedido ADD COLUMN IF NOT EXISTS motivo TEXT;
-- Desde quando está no estado atual (alerta de parado há 4 h úteis).
ALTER TABLE tab_shopify_pedido ADD COLUMN IF NOT EXISTS status_desde TIMESTAMPTZ NOT NULL DEFAULT NOW();
-- Dados do cliente montados da loja, para o REST de cliente e para a tela de cadastro.
ALTER TABLE tab_shopify_pedido ADD COLUMN IF NOT EXISTS cadastro JSONB;
ALTER TABLE tab_shopify_pedido ADD COLUMN IF NOT EXISTS cadastro_tentativas INTEGER NOT NULL DEFAULT 0;
ALTER TABLE tab_shopify_pedido ADD COLUMN IF NOT EXISTS cadastro_erro TEXT;
-- Cadastro validado em simulação: uma vez por pedido, sem gastar tentativa.
ALTER TABLE tab_shopify_pedido ADD COLUMN IF NOT EXISTS cadastro_simulado_em TIMESTAMPTZ;
-- Alertas já enviados: { "travado": "<instante>", "parado": "...", "cancelado": "..." }.
ALTER TABLE tab_shopify_pedido ADD COLUMN IF NOT EXISTS alertas JSONB NOT NULL DEFAULT '{}';
-- Em simulação o pedido aprovado é validado e registrado uma vez, sem gravar na SZ6010.
ALTER TABLE tab_shopify_pedido ADD COLUMN IF NOT EXISTS simulado_em TIMESTAMPTZ;
-- O que o Financeiro aprovou: { cnpj, total, frete, cond, forma, itens }. Se a loja mudar o
-- pedido depois, ele não é enviado: volta para a análise.
ALTER TABLE tab_shopify_pedido ADD COLUMN IF NOT EXISTS aprovado_foto JSONB;
-- Quantas linhas foram gravadas na SZ6010. O pedido só é confirmado com todas numeradas.
ALTER TABLE tab_shopify_pedido ADD COLUMN IF NOT EXISTS linhas_enviadas INTEGER;
-- Cancelado/reembolsado na loja DEPOIS de ir ao ERP: alguém precisa cancelar ou ajustar lá.
ALTER TABLE tab_shopify_pedido ADD COLUMN IF NOT EXISTS cancelado_loja_em TIMESTAMPTZ;
-- Quando a tag erp-<número> foi gravada no pedido da loja.
ALTER TABLE tab_shopify_pedido ADD COLUMN IF NOT EXISTS tag_erp_em TIMESTAMPTZ;

ALTER TABLE tab_shopify_pedido_log ADD COLUMN IF NOT EXISTS loja TEXT NOT NULL DEFAULT 'b2b';

COMMENT ON COLUMN tab_shopify_pedido.status IS
  'recebido | bloqueado | aguardando_cadastro | aguardando_credito | aprovado | reprovado | enviado | confirmado | ignorado. Motivo do estado em motivo; falha de envio em erro.';

CREATE INDEX IF NOT EXISTS ix_shopify_pedido_loja_status ON tab_shopify_pedido (loja, status);
CREATE INDEX IF NOT EXISTS ix_shopify_pedido_log_loja_pedido ON tab_shopify_pedido_log (loja, order_number);

INSERT INTO tab_intranet_permissoes (id_permissao, nome, modulo)
VALUES (8010, 'Financeiro - Pedidos da loja: fila de cadastro (somente leitura)', 'Financeiro')
ON CONFLICT (id_permissao) DO NOTHING;

-- ⚠️ Em produção roda como postgres. Idempotentes.
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE tab_shopify_pedido     TO intranet;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE tab_shopify_pedido_log TO intranet;
