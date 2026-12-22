-- Aplicar como postgres (GRANT no fim). Idempotente.
-- Gestão à Vista — avisos semanais aos gestores pelo WhatsApp, com ciência por
-- ação e prazo nos cards críticos (22/12/2026). Usa o ciclo dos cards da 161.
--
-- tab_painel_aviso          um aviso por gestor e ciclo (o dia do envio da semana):
--                           números do momento do envio (dados), link pessoal
--                           (token), envio, lembrete, abertura e ciência
-- tab_painel_aviso_card     os até 5 cards que pediram ação naquele aviso
-- tab_painel_aviso_promessa o que o gestor assumiu em cada card e se o card andou
--
-- Sobe DESLIGADO (avisoAtivo = false): nada é enviado até alguém ligar na tela de
-- configuração do painel (perm 10005).

CREATE TABLE IF NOT EXISTS tab_painel_aviso (
  id              BIGSERIAL PRIMARY KEY,
  ciclo           DATE        NOT NULL,                 -- dia do envio da semana
  tipo            VARCHAR(12) NOT NULL,                 -- SEMANAL | FECHAMENTO
  mes_ref         DATE,                                 -- mês fechado (1º dia), só no FECHAMENTO
  gestor_id       VARCHAR(20) NOT NULL,                 -- registro da database GESTORES
  gestor_nome     VARCHAR(150) NOT NULL,
  whatsapp        VARCHAR(20),
  setores         TEXT[]      NOT NULL DEFAULT '{}',
  token           VARCHAR(40) NOT NULL UNIQUE,
  teste           BOOLEAN     NOT NULL DEFAULT FALSE,   -- "enviar teste": fora de todas as contas
  dados           JSONB       NOT NULL,                 -- o que o gestor viu (fica guardado)
  lido_em         TIMESTAMPTZ,                          -- leitura do Pipefy usada
  status          VARCHAR(12) NOT NULL DEFAULT 'PENDENTE', -- PENDENTE | ENVIANDO | ENVIADO | ERRO | SEM_WHATSAPP
  tentativas      INTEGER     NOT NULL DEFAULT 0,
  enviado_em      TIMESTAMPTZ,
  erro            TEXT,
  aberto_em       TIMESTAMPTZ,                          -- primeira abertura da página
  aberturas       INTEGER     NOT NULL DEFAULT 0,
  ciencia_em      TIMESTAMPTZ,
  ciencia_tipo    VARCHAR(20),                          -- COMPLETA | SEM_CARDS | SEM_CARDS_PROPRIOS
  lembrete_status VARCHAR(12),                          -- NULL | ENVIANDO | ENVIADO | ERRO
  lembrete_em     TIMESTAMPTZ,
  lembrete_erro   TEXT,
  criado_em       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_painel_aviso_ciclo_gestor ON tab_painel_aviso (ciclo, gestor_id) WHERE NOT teste;
CREATE INDEX IF NOT EXISTS ix_painel_aviso_gestor ON tab_painel_aviso (gestor_id, ciclo);

CREATE TABLE IF NOT EXISTS tab_painel_aviso_card (
  aviso_id       BIGINT      NOT NULL REFERENCES tab_painel_aviso(id) ON DELETE CASCADE,
  card_id        VARCHAR(20) NOT NULL,
  pipe_id        VARCHAR(20) NOT NULL,
  titulo         TEXT,
  setor          VARCHAR(160),
  situacao       VARCHAR(10) NOT NULL,                  -- EXPIRADO | ATRASADO | NO_PRAZO (repassado no prazo)
  dias           INTEGER,                               -- desde o vencimento / na fase
  fase_id        VARCHAR(20),                           -- para saber se andou até a ciência
  responsaveis   TEXT[]      NOT NULL DEFAULT '{}',
  repasse_de     BIGINT,                                -- promessa REPASSAR que trouxe o card
  repassado_por  VARCHAR(150),
  prometido_para DATE,                                  -- promessa anterior que venceu sem andar
  ordem          INTEGER     NOT NULL,
  PRIMARY KEY (aviso_id, card_id)
);

CREATE TABLE IF NOT EXISTS tab_painel_aviso_promessa (
  id            BIGSERIAL PRIMARY KEY,
  aviso_id      BIGINT      NOT NULL REFERENCES tab_painel_aviso(id) ON DELETE CASCADE,
  ciclo         DATE        NOT NULL,
  teste         BOOLEAN     NOT NULL DEFAULT FALSE,
  card_id       VARCHAR(20) NOT NULL,
  pipe_id       VARCHAR(20) NOT NULL,
  gestor_id     VARCHAR(20) NOT NULL,
  gestor_nome   VARCHAR(150) NOT NULL,
  setor         VARCHAR(160),
  acao          VARCHAR(12) NOT NULL,                   -- COBRAR | REDISTRIBUIR | ENCERRAR | REPASSAR
  prazo         DATE,                                   -- NULL no REPASSAR
  setor_destino VARCHAR(160),                           -- só no REPASSAR
  obs           VARCHAR(500),
  criado_em     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  status        VARCHAR(14) NOT NULL DEFAULT 'ABERTA',  -- ABERTA | ANDOU | ANDOU_ATRASO | VENCEU | REPASSADA | ATENDIDA | CANCELADA
  resolvida_em  TIMESTAMPTZ,
  motivo        VARCHAR(40)                             -- evento que resolveu, ou por que foi cancelada
);
-- O primeiro gestor que registra assume o card naquele ciclo
CREATE UNIQUE INDEX IF NOT EXISTS ux_painel_aviso_promessa_card ON tab_painel_aviso_promessa (ciclo, card_id) WHERE NOT teste;
CREATE INDEX IF NOT EXISTS ix_painel_aviso_promessa_status ON tab_painel_aviso_promessa (status, card_id);

INSERT INTO tab_painel_aviso_config (chave, valor) VALUES
  ('avisoAtivo',    'false'),
  ('avisoDia',      '1'),
  ('avisoHora',     '"08:00"'),
  ('primeiroEnvio', '"2027-01-04"'),
  ('feriados',      '["2027-01-01","2027-02-08","2027-02-09","2027-03-26","2027-04-21","2027-05-01","2027-05-27","2027-09-07","2027-10-12","2027-11-02","2027-11-15","2027-11-20","2027-12-25"]'),
  ('templates',     '{"semanal":"1847533623237397","fechamento":"1160384716897492","lembrete":"1103291726065522"}')
ON CONFLICT (chave) DO NOTHING;

-- Permissão da diretoria (configurar e ligar os avisos; painel da Entrega 3).
-- O schema dos testes não tem a tabela de permissões.
DO $$
BEGIN
  IF to_regclass('tab_intranet_permissoes') IS NOT NULL THEN
    INSERT INTO tab_intranet_permissoes (id_permissao, nome, modulo)
    VALUES (10005, 'Gerência - Avisos aos gestores (diretoria)', 'Gerência')
    ON CONFLICT (id_permissao) DO NOTHING;
  END IF;
END $$;

GRANT SELECT, INSERT, UPDATE, DELETE ON tab_painel_aviso, tab_painel_aviso_card, tab_painel_aviso_promessa TO intranet;
GRANT USAGE, SELECT ON SEQUENCE tab_painel_aviso_id_seq, tab_painel_aviso_promessa_id_seq TO intranet;
