-- Aplicar como postgres (GRANT no fim). Idempotente.
--
-- Kanban de Pedidos: acesso do gerente regional (28/12/2026).
-- Quem tem SÓ a 6006 vê os pedidos das BUs dele cujo cliente é das UFs dele OU cuja
-- venda é dele (C5_VEND1). Quem tem 0, 6004 ou 6005 segue vendo tudo.
-- Regra em services/kanbanEscopo.js; cadastro na Gestão de Usuários (perm 1028).

INSERT INTO tab_intranet_permissoes (id_permissao, nome, modulo) VALUES
  (6006, 'SAC - Kanban de Pedidos (regional)', 'SAC')
ON CONFLICT (id_permissao) DO NOTHING;

-- Uma linha por usuário, com listas separadas por vírgula: o cadastro é sempre lido e
-- gravado inteiro, num comando só.
CREATE TABLE IF NOT EXISTS tab_kanban_regional_usuario (
  id_user        INTEGER     PRIMARY KEY REFERENCES tab_intranet_usr(id) ON DELETE CASCADE,
  ufs            TEXT        NOT NULL DEFAULT '',  -- UF do cliente (A1_EST)
  bus            TEXT        NOT NULL DEFAULT '',  -- código da BU (C5_ZTIPO)
  vendedores     TEXT        NOT NULL DEFAULT '',  -- código do vendedor (SA3 / C5_VEND1)
  atualizado_em  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  atualizado_por INTEGER
);

GRANT SELECT, INSERT, UPDATE, DELETE ON tab_kanban_regional_usuario TO intranet;
