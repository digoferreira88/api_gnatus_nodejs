-- 160 — Pedido da loja B2C pelo PedidoVenda/incluir do Protheus — 18/12/2026
--
-- A B2C deixa de usar a staging MURO.dbo.SZ6010 (a 159 previa a faixa 700000 + n, que é do
-- CIOSP). O pedido vai pelo REST PedidoVenda/incluir do Protheus, com id_externo 800000 + n
-- (services/shopifyPedidoVenda.js), que cadastra o cliente novo e inclui o pedido numa
-- transação só. A B2B continua na staging, na faixa 500000 + n.
--
--   envio_em        última tentativa de envio da B2C
--   envio_resultado enviando (chamada em curso, ou a intranet caiu no meio dela), criado,
--                   ja_existia, recusado, sem_licenca, sem_servico, incerto (sem resposta:
--                   o pedido pode existir, e a intranet procura na SC5 antes de repetir) ou
--                   nao_criado (procurou e não existe). Com "simulacao_" na frente, é a
--                   resposta do Protheus a uma simulação
--   envio_total     soma dos itens mandada, para conferir com o pedido que ficou no Protheus
--
-- Estados que mudam na B2C: aguardando_cadastro = cliente novo com algum dado faltando (com
-- tudo preenchido ele segue, e o Protheus o cadastra com o pedido); não passa por "enviado".
--
-- As colunas do cadastro avulso de cliente (REST Cliente/incluir, que não vai existir) saem.
-- A tabela estava vazia em produção quando a 159 foi aplicada (18/12/2026).
--
-- Aplicar junto com a subida da API que a usa, mesmo com as lojas desligadas: a tela da fila
-- lê estas colunas, e a versão anterior lia as que saem.
--
-- Idempotente.

ALTER TABLE tab_shopify_pedido ADD COLUMN IF NOT EXISTS envio_em TIMESTAMPTZ;
ALTER TABLE tab_shopify_pedido ADD COLUMN IF NOT EXISTS envio_resultado TEXT;
ALTER TABLE tab_shopify_pedido ADD COLUMN IF NOT EXISTS envio_total NUMERIC(14,2);

ALTER TABLE tab_shopify_pedido DROP COLUMN IF EXISTS cadastro_tentativas;
ALTER TABLE tab_shopify_pedido DROP COLUMN IF EXISTS cadastro_erro;
ALTER TABLE tab_shopify_pedido DROP COLUMN IF EXISTS cadastro_simulado_em;
