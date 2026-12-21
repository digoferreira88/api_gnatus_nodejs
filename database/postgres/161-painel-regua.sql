-- Aplicar como postgres (GRANT no fim). Idempotente.
-- Gestão à Vista — ciclo dos cards, base dos avisos aos gestores (21/12/2026).
--
-- O espelho da 142 só guarda os cards ABERTOS: concluído, o card some. E o
-- histórico da 137 junta atrasado com expirado e não guarda números por pessoa.
-- Estas tabelas guardam o que falta, sem gastar chamada a mais nas telas: quem
-- grava é a própria leitura agendada do Pipefy (services/painelReguaGravar.js).
--
-- Só entram cards criados a partir de `reguaInicio`. Os mais antigos seguem no
-- espelho e nas telas de sempre.
--
-- tab_painel_aviso_config  configuração dos avisos (chave/valor)
-- tab_painel_card_ciclo    uma linha por card, do começo ao fim; não é apagada
-- tab_painel_card_evento   o que aconteceu com o card e quando
-- tab_painel_regua_dia     fila do dia por total, pipe, setor e pessoa. O que
--                          entrou e o que foi concluído sai do ciclo, pela data.

CREATE TABLE IF NOT EXISTS tab_painel_aviso_config (
  chave          VARCHAR(40) PRIMARY KEY,
  valor          JSONB       NOT NULL,
  atualizado_por VARCHAR(120),
  atualizado_em  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
INSERT INTO tab_painel_aviso_config (chave, valor) VALUES ('reguaInicio', '"2026-12-01"')
ON CONFLICT (chave) DO NOTHING;

CREATE TABLE IF NOT EXISTS tab_painel_card_ciclo (
  card_id            VARCHAR(20) PRIMARY KEY,
  pipe_id            VARCHAR(20) NOT NULL,
  titulo             TEXT,
  fase               VARCHAR(200),
  fase_id            VARCHAR(20),                            -- quem diz se mudou de fase (o nome pode ser trocado)
  responsaveis       TEXT[]      NOT NULL DEFAULT '{}',
  vencimento         TIMESTAMPTZ,
  criado_em          TIMESTAMPTZ NOT NULL,
  situacao           VARCHAR(12) NOT NULL DEFAULT 'ABERTO',  -- ABERTO | CONCLUIDO | EXCLUIDO | SAIU | FORA
  atrasado           BOOLEAN     NOT NULL DEFAULT FALSE,     -- na última leitura
  expirado           BOOLEAN     NOT NULL DEFAULT FALSE,     -- na última leitura
  fase_vencida       BOOLEAN     NOT NULL DEFAULT FALSE,     -- card.late, mesmo se já expirado
  atrasou_em         TIMESTAMPTZ,                            -- primeira vez
  atrasou_resp       TEXT[],                                 -- com quem estava
  expirou_em         TIMESTAMPTZ,
  expirou_resp       TEXT[],
  sumiu_em           TIMESTAMPTZ,                            -- saiu da leitura, falta o Pipefy dizer por quê
  concluido_em       TIMESTAMPTZ,
  concluido_no_prazo BOOLEAN,
  encerrado_em       TIMESTAMPTZ,
  origem             VARCHAR(10) NOT NULL DEFAULT 'LEITURA', -- LEITURA | CARGA
  visto_em           TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_painel_card_ciclo_pipe ON tab_painel_card_ciclo (pipe_id, situacao);
CREATE INDEX IF NOT EXISTS ix_painel_card_ciclo_fim  ON tab_painel_card_ciclo (concluido_em);

CREATE TABLE IF NOT EXISTS tab_painel_card_evento (
  id           BIGSERIAL PRIMARY KEY,
  card_id      VARCHAR(20) NOT NULL,
  pipe_id      VARCHAR(20) NOT NULL,
  tipo         VARCHAR(12) NOT NULL,   -- ENTROU | MUDOU_FASE | MUDOU_RESP | ATRASOU | EXPIROU | CONCLUIU | SAIU | VOLTOU
  em           TIMESTAMPTZ NOT NULL,   -- quando aconteceu (a data real, se o Pipefy informa)
  de           JSONB,                  -- fase ou lista de responsáveis
  para         JSONB,
  responsaveis TEXT[]      NOT NULL DEFAULT '{}',   -- com quem o card estava
  gravado_em   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS ix_painel_card_evento_card ON tab_painel_card_evento (card_id, em);
CREATE INDEX IF NOT EXISTS ix_painel_card_evento_tipo ON tab_painel_card_evento (tipo, em);

CREATE TABLE IF NOT EXISTS tab_painel_regua_dia (
  dia           DATE         NOT NULL,
  tipo          VARCHAR(10)  NOT NULL,   -- total | pipe | setor | pessoa
  chave         VARCHAR(160) NOT NULL,
  nome          VARCHAR(160),
  abertos       INTEGER      NOT NULL DEFAULT 0,
  no_prazo      INTEGER      NOT NULL DEFAULT 0,
  atrasados     INTEGER      NOT NULL DEFAULT 0,
  expirados     INTEGER      NOT NULL DEFAULT 0,
  atualizado_em TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  PRIMARY KEY (dia, tipo, chave)
);

GRANT SELECT, INSERT, UPDATE, DELETE ON tab_painel_aviso_config, tab_painel_card_ciclo, tab_painel_card_evento, tab_painel_regua_dia TO intranet;
GRANT USAGE, SELECT ON SEQUENCE tab_painel_card_evento_id_seq TO intranet;
