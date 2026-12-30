-- 167 — Fiscal: aba "Pendentes no Protheus" da tela de NFS-e — 30/12/2026
--
-- Spec: docs/superpowers/specs/2026-12-29-nfse-pendentes-protheus-design.md
-- Só a permissão: ver as NFS-e do Asaas que não entraram no Protheus e enviá-las. NÃO permite
-- emitir NFS-e (isso é a 16001). Idempotente.

INSERT INTO tab_intranet_permissoes (id_permissao, nome, modulo)
VALUES (16004, 'Fiscal - NFS-e pendentes no Protheus (ver e enviar)', 'Fiscal')
ON CONFLICT (id_permissao) DO NOTHING;
