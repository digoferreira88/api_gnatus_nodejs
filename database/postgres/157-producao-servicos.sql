-- Aplicar como postgres ANTES de recarregar a API com este código.
-- 157 — Produção: serviços sem OP (embalagem etc.) na Produtividade — 01/12/2026
--
-- Spec: docs/superpowers/specs/2026-12-01-producao-servicos-sem-op-design.md
-- A colaboradora aponta no quiosque serviços que não são OP; o gestor cadastra o serviço
-- com unidade (no plural: "caixas") e tempo padrão OPCIONAL (sem padrão = só horas).
-- Regras de cálculo: services/producaoProdutividade.js.
--
-- Aditiva: o código anterior (só OP) continua funcionando com ela aplicada — as linhas
-- existentes ficam tipo = 'op'. Idempotente.

CREATE TABLE IF NOT EXISTS tab_prod_prt_servico (
    id               SERIAL PRIMARY KEY,
    nome             varchar(80) NOT NULL,
    unidade          varchar(30) NOT NULL DEFAULT 'unidades',
    tempo_total_seg  numeric(12,2) CHECK (tempo_total_seg IS NULL OR tempo_total_seg > 0),  -- NULL = sem padrão
    qtde_base        numeric(12,2) NOT NULL DEFAULT 1 CHECK (qtde_base > 0),
    ativo            boolean NOT NULL DEFAULT true,
    criado_em        timestamptz NOT NULL DEFAULT NOW(),
    atualizado_por   int REFERENCES tab_intranet_usr(id) ON DELETE SET NULL,
    atualizado_em    timestamptz NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_prod_prt_servico_nome ON tab_prod_prt_servico (UPPER(nome));

ALTER TABLE tab_prod_prt_apontamento ADD COLUMN IF NOT EXISTS tipo varchar(10) NOT NULL DEFAULT 'op';
ALTER TABLE tab_prod_prt_apontamento ADD COLUMN IF NOT EXISTS servico_id int REFERENCES tab_prod_prt_servico(id) ON DELETE RESTRICT;
ALTER TABLE tab_prod_prt_apontamento ALTER COLUMN op_protheus DROP NOT NULL;
ALTER TABLE tab_prod_prt_apontamento ALTER COLUMN produto_codigo DROP NOT NULL;
ALTER TABLE tab_prod_prt_apontamento DROP CONSTRAINT IF EXISTS ck_prod_prt_apont_tipo;
ALTER TABLE tab_prod_prt_apontamento ADD CONSTRAINT ck_prod_prt_apont_tipo CHECK (
     (tipo = 'op'      AND op_protheus IS NOT NULL AND produto_codigo IS NOT NULL AND servico_id IS NULL)
  OR (tipo = 'servico' AND servico_id IS NOT NULL AND op_protheus IS NULL AND produto_codigo IS NULL));

-- A mesma pessoa não abre o mesmo serviço duas vezes (várias pessoas no mesmo serviço, pode).
CREATE UNIQUE INDEX IF NOT EXISTS ux_prod_prt_apont_servico_aberto
    ON tab_prod_prt_apontamento (colaborador_id, servico_id)
 WHERE tipo = 'servico' AND fim_em IS NULL AND NOT cancelado;
CREATE INDEX IF NOT EXISTS ix_prod_prt_apont_servico ON tab_prod_prt_apontamento (servico_id) WHERE servico_id IS NOT NULL;

GRANT SELECT, INSERT, UPDATE, DELETE ON tab_prod_prt_servico TO intranet;
GRANT USAGE, SELECT ON SEQUENCE tab_prod_prt_servico_id_seq TO intranet;
