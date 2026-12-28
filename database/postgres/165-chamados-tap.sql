-- Aplicar como postgres (GRANT no fim), depois da 164. Idempotente.
--
-- TAP: Termo de Abertura de Projeto dos chamados do tipo PROJETO (28/12/2026).
-- Seções e campos do documento em services/tapModelo.js; regras em services/tapAcoes.js.

-- O id é o número do código: TAP-TI-001.
CREATE TABLE IF NOT EXISTS tab_ti_tap (
  id          SERIAL      PRIMARY KEY,
  chamado_id  INTEGER     NOT NULL UNIQUE REFERENCES tab_ti_chamado(id) ON DELETE CASCADE,
  criado_em   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- numero 0 = versão 1.0, 1 = 1.1... A anterior continua valendo até a nova ser aprovada.
CREATE TABLE IF NOT EXISTS tab_ti_tap_versao (
  id           SERIAL      PRIMARY KEY,
  tap_id       INTEGER     NOT NULL REFERENCES tab_ti_tap(id) ON DELETE CASCADE,
  numero       INTEGER     NOT NULL,
  status       VARCHAR(20) NOT NULL CHECK (status IN ('EM_ELABORACAO','EM_ANALISE','EM_APROVACAO','APROVADO','REPROVADO')),
  conteudo     JSONB       NOT NULL,
  revisoes     JSONB       NOT NULL DEFAULT '{}',  -- { secao: n }: evita um salvar por cima do outro
  rodada       INTEGER     NOT NULL DEFAULT 0,     -- cada envio para assinatura é uma rodada
  motivo       TEXT,                               -- por que a versão foi aberta
  criado_por   INTEGER     NOT NULL REFERENCES tab_intranet_usr(id),
  criado_em    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  aprovada_em  TIMESTAMPTZ,
  UNIQUE (tap_id, numero)
);

CREATE TABLE IF NOT EXISTS tab_ti_tap_assinatura (
  id           SERIAL       PRIMARY KEY,
  versao_id    INTEGER      NOT NULL REFERENCES tab_ti_tap_versao(id) ON DELETE CASCADE,
  rodada       INTEGER      NOT NULL,
  papel        VARCHAR(20)  NOT NULL CHECK (papel IN ('SOLICITANTE','GESTOR','SUPERVISOR_TI','PATROCINADOR')),
  usuario_id   INTEGER      NOT NULL REFERENCES tab_intranet_usr(id),
  nome         VARCHAR(255) NOT NULL,              -- nome na data; não muda se o cadastro mudar
  decisao      VARCHAR(10)  CHECK (decisao IN ('APROVADO','REPROVADO')),
  motivo       TEXT,
  decidido_em  TIMESTAMPTZ,
  UNIQUE (versao_id, rodada, papel)
);
CREATE INDEX IF NOT EXISTS ix_ti_tap_assinatura_usuario ON tab_ti_tap_assinatura (usuario_id);

CREATE TABLE IF NOT EXISTS tab_ti_tap_alteracao (
  id         SERIAL      PRIMARY KEY,
  versao_id  INTEGER     NOT NULL REFERENCES tab_ti_tap_versao(id) ON DELETE CASCADE,
  secao      VARCHAR(30) NOT NULL,
  autor_id   INTEGER     NOT NULL REFERENCES tab_intranet_usr(id),
  da_ti      BOOLEAN     NOT NULL,
  antes      JSONB       NOT NULL,
  depois     JSONB       NOT NULL,
  criado_em  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS ix_ti_tap_alteracao ON tab_ti_tap_alteracao (versao_id, id);

GRANT SELECT, INSERT, UPDATE, DELETE ON tab_ti_tap, tab_ti_tap_versao, tab_ti_tap_assinatura, tab_ti_tap_alteracao TO intranet;
GRANT USAGE, SELECT ON SEQUENCE tab_ti_tap_id_seq, tab_ti_tap_versao_id_seq, tab_ti_tap_assinatura_id_seq, tab_ti_tap_alteracao_id_seq TO intranet;
