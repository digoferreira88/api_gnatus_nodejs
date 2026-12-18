-- 126 — Aprovação de venda no boleto (pedido Shopify) — 01/10/2026
--
-- Regra de negócio (decisão do usuário):
--   BOLETO       -> toda venda passa por aprovação/reprovação de quem tem a
--                   permissão **8006 — Financeiro / Liberação Financeira** (7 usuários
--                   hoje). SÓ a 8006: a fila não é visível para mais ninguém — nem
--                   para a 8007 (somente-visualização da Liberação), por decisão do
--                   usuário em 02/10. Pedido de cliente parado por crédito é
--                   informação sensível.
--   PIX e CARTÃO -> a Getnet liquida, o Shopify marca PAID e o pedido segue sozinho.
--
-- Por que o boleto é diferente: ele não é pagamento, é promessa de pagamento. A
-- mercadoria sai antes do dinheiro entrar, então alguém precisa olhar o risco do
-- cliente antes. Confirmado no pedido de teste: boleto fica `SALE/PENDING` no Shopify
-- e nunca vira PAID sozinho; cartão virou `SALE/SUCCESS` + PAID na hora.
--
-- A análise NÃO é um botão cego: a intranet já tem o módulo de crédito
-- (`GET /credito/analise/:cod/:loja`, perm 15100) com score interno 0-1000 do
-- Protheus, bureau e parecer. O aprovador decide vendo esses dados.
--
-- ⚠️ Nenhuma permissão é criada aqui: a 8006 JÁ EXISTE em produção e é reaproveitada
-- de propósito — quem libera pedido travado por crédito hoje é quem deve liberar a
-- venda no boleto da loja. (Nota de método: a 8006 não aparecia no Postgres LOCAL,
-- que é cópia de desenvolvimento desatualizada. Catálogo de permissão confere-se
-- contra produção.)

-- Rastro de quem decidiu. Sem isto, "quem liberou este pedido?" não tem resposta.
ALTER TABLE tab_shopify_pedido ADD COLUMN IF NOT EXISTS decidido_por    TEXT;
ALTER TABLE tab_shopify_pedido ADD COLUMN IF NOT EXISTS decidido_em     TIMESTAMPTZ;
ALTER TABLE tab_shopify_pedido ADD COLUMN IF NOT EXISTS decisao_motivo  TEXT;

-- Guarda a foto do crédito no instante da decisão. O score muda com o tempo; se
-- alguém questionar a liberação meses depois, o número de hoje é o que vale.
ALTER TABLE tab_shopify_pedido ADD COLUMN IF NOT EXISTS credito_score   INTEGER;
ALTER TABLE tab_shopify_pedido ADD COLUMN IF NOT EXISTS credito_resumo  TEXT;

COMMENT ON COLUMN tab_shopify_pedido.status IS
  'recebido | bloqueado (impedimento de dado: cliente fora da SA1, pagamento fora da faixa, item sem SKU) | aguardando_credito (boleto, espera a perm 8006) | aprovado | reprovado | enviado (gravado na SZ6010) | confirmado (Z6_NUM voltou) | erro | ignorado';

-- Fila de aprovação: o que está esperando decisão humana.
CREATE INDEX IF NOT EXISTS ix_shopify_pedido_fila_credito
    ON tab_shopify_pedido (recebido_em)
 WHERE status = 'aguardando_credito';

-- ⚠️ A rotina ADVPL que consome a SZ6010 leva entre 15 e 40 minutos (medido no
-- pedido #1089: gravado 09:33, pedido 097382 criado depois das 09:49). Qualquer
-- alarme de "pedido travado" precisa de janela folgada — alarmar em 5 minutos vira
-- ruído e ninguém olha mais.
COMMENT ON INDEX ix_shopify_pedido_travado IS
  'Pedido enviado a staging e sem Z6_NUM. A rotina do ERP leva 15-40 min: so considerar travado depois de ~2h.';
