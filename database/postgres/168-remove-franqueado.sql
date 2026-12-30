-- 168 — Remove a tabela de login de franqueado, de um projeto legado — 30/12/2026
--
-- Aplicar DEPOIS de publicar o middlewares/authentication.js que só aceita usuário interno.
-- Se houver qualquer cadastro nela, para sem apagar nada. Idempotente.
DO $$
DECLARE tem boolean;
BEGIN
  IF to_regclass('tab_intranet_usr_franqueado') IS NULL THEN RETURN; END IF;
  EXECUTE 'SELECT EXISTS (SELECT 1 FROM tab_intranet_usr_franqueado)' INTO tem;
  IF tem THEN RAISE EXCEPTION 'tab_intranet_usr_franqueado tem cadastros: nada foi removido'; END IF;
  DROP TABLE tab_intranet_usr_franqueado;
END $$;
