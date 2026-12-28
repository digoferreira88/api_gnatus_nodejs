-- Aplicar como postgres (GRANT no fim). Idempotente.
--
-- Chamados de TI (28/12/2026): substitui o pipe 15 "SOLICITAÇÕES T.I." do Pipefy.
-- Regras em services/chamadoRegras.js e services/chamadoAcoes.js; perguntas de cada tipo
-- em services/chamadoTipos.js. Nenhum job muda status: chamado não se encerra por tempo.

INSERT INTO tab_intranet_permissoes (id_permissao, nome, modulo) VALUES
  (1036, 'Tecnologia - Atendimento de Chamados', 'Tecnologia')
ON CONFLICT (id_permissao) DO NOTHING;

CREATE TABLE IF NOT EXISTS tab_ti_chamado_tipo (
  codigo      VARCHAR(30)  PRIMARY KEY,
  nome        VARCHAR(80)  NOT NULL,
  dias_prazo  INTEGER      CHECK (dias_prazo BETWEEN 1 AND 365),  -- NULL = sem prazo (projeto)
  ativo       BOOLEAN      NOT NULL DEFAULT TRUE,
  ordem       INTEGER      NOT NULL
);

-- DO NOTHING: nome, prazo e ativo são editados pela TI na tela.
INSERT INTO tab_ti_chamado_tipo (codigo, nome, dias_prazo, ordem) VALUES
  ('SUPORTE', 'Suporte técnico (help desk)', 15, 1),
  ('ACESSO', 'Acesso', 15, 2),
  ('EMAIL', 'E-mail', 15, 3),
  ('INTERNET', 'Internet', 15, 4),
  ('REDE_LOCAL', 'Rede local', 15, 5),
  ('IMPRESSORA', 'Suporte impressora', 15, 6),
  ('MANUTENCAO', 'Manutenção de equipamento', 15, 7),
  ('INSTALACAO_SOFTWARE', 'Instalação de software', 15, 8),
  ('COMPRA_EQUIPAMENTO', 'Compra de equipamento', 15, 9),
  ('COMPRA_SOFTWARE', 'Compra de software', 15, 10),
  ('CHEGADA', 'Chegada de novo colaborador', 15, 11),
  ('DESLIGAMENTO', 'Desligamento de colaborador', 15, 12),
  ('PROJETO', 'Desenvolvimento de projeto', NULL, 13),
  ('TEMPLATE_WHATSAPP', 'Template para WhatsApp', 15, 14),
  ('SUPORTE_PIPEFY', 'Suporte Pipefy', 15, 15)
ON CONFLICT (codigo) DO NOTHING;

CREATE TABLE IF NOT EXISTS tab_ti_chamado (
  id              SERIAL       PRIMARY KEY,
  envio_id        UUID         NOT NULL UNIQUE,   -- gerado no formulário: clique duplo não duplica
  tipo            VARCHAR(30)  NOT NULL REFERENCES tab_ti_chamado_tipo(codigo),
  titulo          VARCHAR(150) NOT NULL,
  descricao       TEXT         NOT NULL,
  respostas       JSONB        NOT NULL DEFAULT '{}',
  bloqueia        BOOLEAN      NOT NULL DEFAULT FALSE,
  status          VARCHAR(20)  NOT NULL DEFAULT 'NOVO' CHECK (status IN ('NOVO','EM_ATENDIMENTO','AGUARDANDO_USUARIO',
                    'ORCAMENTO','APROVACAO','COMPRAS','RESOLVIDO','ENCERRADO','CANCELADO')),
  prioridade      VARCHAR(10)  NOT NULL DEFAULT 'MEDIA' CHECK (prioridade IN ('BAIXA','MEDIA','ALTA','URGENTE')),
  solicitante_id  INTEGER      NOT NULL REFERENCES tab_intranet_usr(id),
  aberto_por      INTEGER      NOT NULL REFERENCES tab_intranet_usr(id),
  setor           VARCHAR(120) NOT NULL,
  responsavel_id  INTEGER      REFERENCES tab_intranet_usr(id),
  prazo           DATE,
  prazo_original  DATE,                           -- o primeiro prazo; não muda depois
  sc_numero       VARCHAR(20),                    -- SC no Protheus, só anotação
  solucao         TEXT,
  nota            SMALLINT     CHECK (nota BETWEEN 1 AND 5),
  nota_obs        TEXT,
  assumido_em     TIMESTAMPTZ,                    -- primeira vez que alguém assumiu
  resolvido_em    TIMESTAMPTZ,                    -- última resolução
  encerrado_em    TIMESTAMPTZ,
  criado_em       TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  atualizado_em   TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_ti_chamado_responsavel CHECK (responsavel_id IS NOT NULL OR status IN ('NOVO','CANCELADO'))
);
CREATE INDEX IF NOT EXISTS ix_ti_chamado_status      ON tab_ti_chamado (status);
CREATE INDEX IF NOT EXISTS ix_ti_chamado_solicitante ON tab_ti_chamado (solicitante_id);
CREATE INDEX IF NOT EXISTS ix_ti_chamado_responsavel ON tab_ti_chamado (responsavel_id);

CREATE TABLE IF NOT EXISTS tab_ti_chamado_evento (
  id          SERIAL      PRIMARY KEY,
  chamado_id  INTEGER     NOT NULL REFERENCES tab_ti_chamado(id) ON DELETE CASCADE,
  tipo        VARCHAR(20) NOT NULL,
  autor_id    INTEGER     NOT NULL REFERENCES tab_intranet_usr(id),
  interno     BOOLEAN     NOT NULL DEFAULT FALSE,  -- TRUE = só a TI vê
  texto       TEXT,
  dados       JSONB       NOT NULL DEFAULT '{}',   -- { campo: { de, para } }
  criado_em   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS ix_ti_chamado_evento ON tab_ti_chamado_evento (chamado_id, id);

CREATE TABLE IF NOT EXISTS tab_ti_chamado_anexo (
  id           SERIAL       PRIMARY KEY,
  chamado_id   INTEGER      NOT NULL REFERENCES tab_ti_chamado(id) ON DELETE CASCADE,
  evento_id    INTEGER      NOT NULL REFERENCES tab_ti_chamado_evento(id) ON DELETE CASCADE,
  interno      BOOLEAN      NOT NULL DEFAULT FALSE,
  nome         VARCHAR(255) NOT NULL,
  caminho      TEXT         NOT NULL,              -- relativo a UPLOAD_DIR
  mime         VARCHAR(120) NOT NULL,
  tamanho      INTEGER      NOT NULL,
  enviado_por  INTEGER      NOT NULL REFERENCES tab_intranet_usr(id),
  criado_em    TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS ix_ti_chamado_anexo ON tab_ti_chamado_anexo (chamado_id);

CREATE TABLE IF NOT EXISTS tab_ti_chamado_check (
  chamado_id  INTEGER     NOT NULL REFERENCES tab_ti_chamado(id) ON DELETE CASCADE,
  item        VARCHAR(40) NOT NULL,
  feito       BOOLEAN     NOT NULL DEFAULT FALSE,
  feito_por   INTEGER     REFERENCES tab_intranet_usr(id),
  feito_em    TIMESTAMPTZ,
  PRIMARY KEY (chamado_id, item)
);

-- Fila de e-mails: gravada na mesma transação da ação, enviada depois (services/chamadoEmail.js).
CREATE TABLE IF NOT EXISTS tab_ti_chamado_email (
  id          SERIAL       PRIMARY KEY,
  chamado_id  INTEGER      NOT NULL REFERENCES tab_ti_chamado(id) ON DELETE CASCADE,
  evento_id   INTEGER      NOT NULL REFERENCES tab_ti_chamado_evento(id) ON DELETE CASCADE,
  para        VARCHAR(150) NOT NULL,
  assunto     VARCHAR(255) NOT NULL,
  html        TEXT         NOT NULL,
  texto       TEXT         NOT NULL,
  status      VARCHAR(10)  NOT NULL DEFAULT 'PENDENTE' CHECK (status IN ('PENDENTE','ENVIANDO','ENVIADO','FALHA')),
  tentativas  INTEGER      NOT NULL DEFAULT 0,
  proxima_em  TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  erro        TEXT,
  criado_em   TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  enviado_em  TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS ix_ti_chamado_email_fila    ON tab_ti_chamado_email (proxima_em) WHERE status IN ('PENDENTE','ENVIANDO');
CREATE INDEX IF NOT EXISTS ix_ti_chamado_email_chamado ON tab_ti_chamado_email (chamado_id);

CREATE TABLE IF NOT EXISTS tab_ti_chamado_config (
  chave  VARCHAR(40) PRIMARY KEY,
  valor  JSONB       NOT NULL
);
-- liberado = FALSE: só a TI (1036) enxerga e abre. Ligar na tela, depois da Entrega 2 (TAP).
INSERT INTO tab_ti_chamado_config (chave, valor) VALUES ('liberado', 'false') ON CONFLICT (chave) DO NOTHING;

GRANT SELECT, INSERT, UPDATE, DELETE ON tab_ti_chamado_tipo, tab_ti_chamado, tab_ti_chamado_evento,
  tab_ti_chamado_anexo, tab_ti_chamado_check, tab_ti_chamado_email, tab_ti_chamado_config TO intranet;
GRANT USAGE, SELECT ON SEQUENCE tab_ti_chamado_id_seq, tab_ti_chamado_evento_id_seq,
  tab_ti_chamado_anexo_id_seq, tab_ti_chamado_email_id_seq TO intranet;
