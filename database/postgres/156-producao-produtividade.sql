-- Aplicar como postgres ANTES de recarregar a API com este código.
-- 156 — Produção: produtividade por OP (apontamento na bancada) — 30/11/2026
--
-- Substitui a planilha do gerente (docs/Produção/MONITORAMENTO_JIGA_03_V6.xlsx) até o
-- módulo RHP absorver este controle. A colaboradora aponta INÍCIO e FIM da OP num
-- quiosque (hora do servidor); o gestor vê eficiência contra o tempo padrão do produto.
-- Regras de cálculo: services/producaoProdutividade.js.
--
-- Carga inicial (equipe, tempos padrão e histórico da planilha):
--   node scripts/importar-produtividade-planilha.js            (simula e confere)
--   node scripts/importar-produtividade-planilha.js --aplicar
--
-- Permissões:
--   14004 = Produção - Apontamento de OP (quiosque da bancada)
--   14005 = Produção - Produtividade (gestor: painel, correções, tempos padrão, equipe)
--
-- Idempotente.

INSERT INTO tab_intranet_permissoes (id_permissao, nome, modulo)
VALUES (14004, 'Producao - Apontamento de OP (quiosque)', 'Producao')
ON CONFLICT (id_permissao) DO NOTHING;
INSERT INTO tab_intranet_permissoes (id_permissao, nome, modulo)
VALUES (14005, 'Producao - Produtividade (gestor)', 'Producao')
ON CONFLICT (id_permissao) DO NOTHING;

-- Equipe da bancada. Sem login próprio: a colaboradora escolhe o nome no quiosque.
-- cpf fica para amarrar com a SRA010 quando o RHP absorver isto.
CREATE TABLE IF NOT EXISTS tab_prod_prt_colaborador (
    id         SERIAL PRIMARY KEY,
    nome       varchar(120) NOT NULL,
    cpf        varchar(14),
    ativo      boolean NOT NULL DEFAULT true,
    criado_em  timestamptz NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_prod_prt_colab_nome ON tab_prod_prt_colaborador (UPPER(nome));

-- Tempo padrão por produto, parametrizado como na planilha: "X tempo para N unidades".
-- Unitário = tempo_total_seg / qtde_base.
CREATE TABLE IF NOT EXISTS tab_prod_prt_tempo_padrao (
    produto_codigo     varchar(20) PRIMARY KEY,
    produto_descricao  varchar(200),
    tempo_total_seg    numeric(12,2) NOT NULL CHECK (tempo_total_seg > 0),
    qtde_base          numeric(12,2) NOT NULL DEFAULT 1 CHECK (qtde_base > 0),
    qtde_funcionarios  smallint,
    atualizado_por     int REFERENCES tab_intranet_usr(id) ON DELETE SET NULL,
    atualizado_em      timestamptz NOT NULL DEFAULT NOW()
);

-- 1 linha = 1 produto de 1 OP feito por 1 colaboradora.
CREATE TABLE IF NOT EXISTS tab_prod_prt_apontamento (
    id                 SERIAL PRIMARY KEY,
    op_filial          varchar(4)  NOT NULL DEFAULT '01',
    op_protheus        varchar(20) NOT NULL,           -- C2_NUM (6 dígitos)
    op_item            varchar(4),                      -- C2_ITEM (vazio no histórico da planilha)
    produto_codigo     varchar(20) NOT NULL,
    produto_descricao  varchar(200),
    qt_op              numeric(15,4),
    qt_produzida       numeric(15,4),                   -- NULL = igual à qt_op
    colaborador_id     int REFERENCES tab_prod_prt_colaborador(id) ON DELETE SET NULL,
    inicio_em          timestamptz,
    fim_em             timestamptz,
    observacao         text,
    origem             varchar(20) NOT NULL DEFAULT 'quiosque',  -- quiosque | gestor | planilha
    cancelado          boolean NOT NULL DEFAULT false,
    cancelado_motivo   text,
    criado_por         int REFERENCES tab_intranet_usr(id) ON DELETE SET NULL,
    criado_em          timestamptz NOT NULL DEFAULT NOW(),
    atualizado_por     int REFERENCES tab_intranet_usr(id) ON DELETE SET NULL,
    atualizado_em      timestamptz NOT NULL DEFAULT NOW()
);
-- OP + produto só pode estar ativa uma vez (cancelada libera).
CREATE UNIQUE INDEX IF NOT EXISTS ux_prod_prt_apont_op_prod
    ON tab_prod_prt_apontamento (op_filial, op_protheus, produto_codigo) WHERE NOT cancelado;
CREATE INDEX IF NOT EXISTS ix_prod_prt_apont_inicio ON tab_prod_prt_apontamento (inicio_em DESC);
CREATE INDEX IF NOT EXISTS ix_prod_prt_apont_colab  ON tab_prod_prt_apontamento (colaborador_id, inicio_em DESC);
CREATE INDEX IF NOT EXISTS ix_prod_prt_apont_aberto ON tab_prod_prt_apontamento (colaborador_id) WHERE fim_em IS NULL AND NOT cancelado;

-- Toda correção do gestor fica registrada (antes → depois).
CREATE TABLE IF NOT EXISTS tab_prod_prt_apontamento_log (
    id              SERIAL PRIMARY KEY,
    apontamento_id  int NOT NULL REFERENCES tab_prod_prt_apontamento(id) ON DELETE CASCADE,
    acao            varchar(20) NOT NULL,              -- criar | iniciar | finalizar | editar | cancelar
    antes           jsonb,
    depois          jsonb,
    feito_por       int REFERENCES tab_intranet_usr(id) ON DELETE SET NULL,
    feito_em        timestamptz NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS ix_prod_prt_apont_log ON tab_prod_prt_apontamento_log (apontamento_id, feito_em DESC);

-- Parâmetros (linha única), mesmos da aba INSTRUÇÕES da planilha.
CREATE TABLE IF NOT EXISTS tab_prod_prt_param (
    id              smallint PRIMARY KEY DEFAULT 1 CHECK (id = 1),
    tolerancia      numeric(5,4) NOT NULL DEFAULT 0.10,   -- ± sobre o tempo padrão
    alerta_pct      numeric(5,4) NOT NULL DEFAULT 0.85,   -- OP em andamento: atenção a partir de
    limite_dias     numeric(6,2) NOT NULL DEFAULT 15,     -- tempo real acima disso = suspeito
    atualizado_por  int REFERENCES tab_intranet_usr(id) ON DELETE SET NULL,
    atualizado_em   timestamptz NOT NULL DEFAULT NOW()
);
INSERT INTO tab_prod_prt_param (id) VALUES (1) ON CONFLICT (id) DO NOTHING;

GRANT SELECT, INSERT, UPDATE, DELETE ON
    tab_prod_prt_colaborador, tab_prod_prt_tempo_padrao, tab_prod_prt_apontamento,
    tab_prod_prt_apontamento_log, tab_prod_prt_param
TO intranet;
GRANT USAGE, SELECT ON SEQUENCE
    tab_prod_prt_colaborador_id_seq, tab_prod_prt_apontamento_id_seq, tab_prod_prt_apontamento_log_id_seq
TO intranet;
