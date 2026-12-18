-- Aplicar como postgres ANTES de recarregar a API com este código.
-- 158 — Fiscal: Validador da Reforma Tributária — 18/12/2026
--
-- Spec: docs/superpowers/specs/2026-12-18-validador-fiscal-reforma-design.md
-- Os dados da carga ficam em arquivo (storage/validador-fiscal/); aqui só o que é da
-- equipe: quem marcou cada verificação como revisada. Uma linha por verificação; desfazer
-- apaga a linha e o histórico fica em tab_auditoria. Aditiva e idempotente.

CREATE TABLE IF NOT EXISTS tab_fiscal_validador_revisao (
    verificacao_id  varchar(10) PRIMARY KEY,
    quantidade      integer     NOT NULL,   -- quantos registros havia; se crescer, volta a acusar
    revisado_por    integer     REFERENCES tab_intranet_usr(id) ON DELETE SET NULL,
    revisado_em     timestamptz NOT NULL DEFAULT NOW()
);

GRANT SELECT, INSERT, UPDATE, DELETE ON tab_fiscal_validador_revisao TO intranet;

INSERT INTO tab_intranet_permissoes (id_permissao, nome, modulo)
VALUES (16002, 'Fiscal - Validador da Reforma Tributária', 'Fiscal')
ON CONFLICT (id_permissao) DO NOTHING;
