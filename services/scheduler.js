// Scheduler central — agenda jobs cron via node-schedule.
//
// Atualmente roda 1 job:
//   - cobranca-whatsapp-disparo: 09:00 todo dia. Verifica titulos SE1
//     vencendo amanha (D-1), hoje (D0) e vencidos ha 3 dias sem pagamento
//     (D+3) e dispara templates WhatsApp via SURI.
//
// O scheduler so liga se a flag PG `tab_cobranca_whatsapp_config(automacao_ativa)`
// estiver 'true' — assim a UI de Tecnologia liga/desliga sem precisar mexer em
// codigo nem reiniciar o backend.
//
// Inicializacao: chame `Scheduler.start(app)` no index.js apos o registro de
// rotas e services.

const schedule = require('node-schedule');

const jobs = {};
const CRON_DIARIO = '0 9 * * *';  // 09:00 todo dia

// Tipos de disparo + delta de dias e modo de comparacao do vencimento.
//   mode 'exato'  = E1_VENCREA exatamente igual a (hoje + delta)
//   mode 'janela' = E1_VENCREA BETWEEN (hoje+delta) E (hoje+deltaMax)
//                  delta = limite mais antigo (negativo), deltaMax = mais recente
const TIPOS = [
  { tipo: 'D-1', delta: 1,  mode: 'exato',  desc: 'lembrete amanha' },               // amanha
  { tipo: 'D0',  delta: 0,  mode: 'exato',  desc: 'vencimento hoje' },               // hoje
  { tipo: 'D+3', delta: -3, deltaMax: -1, mode: 'janela', desc: 'atraso 1 a 3 dias' } // venceu ha 1, 2 ou 3 dias
];

const fmtDataBR = (ymd) => {
  if (!ymd || String(ymd).length !== 8) return '';
  return `${ymd.slice(6, 8)}/${ymd.slice(4, 6)}/${ymd.slice(0, 4)}`;
};
const fmtMoeda = (n) => Number(n || 0).toLocaleString('pt-BR', {
  minimumFractionDigits: 2, maximumFractionDigits: 2
});

// Soma `delta` dias na data atual e retorna no formato YYYYMMDD (Protheus).
function ymdComOffset(deltaDias) {
  const d = new Date();
  d.setDate(d.getDate() + deltaDias);
  return `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
}

// Busca titulos no Protheus pra um delta especifico.
//   mode 'exato' (default): E1_VENCREA EXATAMENTE igual a (hoje + delta)
//   mode 'janela': E1_VENCREA BETWEEN (hoje+delta) AND (hoje+deltaMax)
//                  ex: delta=-3, deltaMax=-1 -> titulos com 1, 2 ou 3 dias de atraso
//   Inclui DATEDIFF como dias_atraso pra ordenar/exibir.
async function buscarTitulos(Protheus, deltaDias, mode = 'exato', deltaMax = null) {
  const ymd = ymdComOffset(deltaDias);
  const params = { ymd };
  let condVenc;
  if (mode === 'janela') {
    const ymdFim = ymdComOffset(deltaMax);
    params.ymdFim = ymdFim;
    condVenc = `CONVERT(date, se1.E1_VENCREA, 112) BETWEEN CONVERT(date, @ymd, 112) AND CONVERT(date, @ymdFim, 112)`;
  } else {
    condVenc = `CONVERT(date, se1.E1_VENCREA, 112) = CONVERT(date, @ymd, 112)`;
  }
  return Protheus.connectAndQuery(`
    SELECT
      RTRIM(se1.E1_FILIAL)  filial,
      RTRIM(se1.E1_PREFIXO) prefixo,
      RTRIM(se1.E1_NUM)     numero,
      RTRIM(se1.E1_PARCELA) parcela,
      RTRIM(se1.E1_CLIENTE) cliente_cod,
      RTRIM(se1.E1_LOJA)    cliente_loja,
      RTRIM(COALESCE(NULLIF(sa1.A1_NOME, ''), se1.E1_NOMCLI)) cliente_nome,
      RTRIM(sa1.A1_DDD)     ddd,
      RTRIM(sa1.A1_TEL)     tel_fixo,
      RTRIM(sa1.A1_DDDCEL)  dddcel,
      RTRIM(sa1.A1_PESSOA)  pessoa,
      se1.E1_VALOR          valor,
      se1.E1_SALDO          saldo,
      RTRIM(se1.E1_VENCREA) vencimento,
      RTRIM(se1.E1_NUM)     nf,
      RTRIM(se1.E1_FORMAPG) forma_pgto,
      DATEDIFF(day, CONVERT(date, se1.E1_VENCREA, 112), CONVERT(date, GETDATE())) dias_atraso
    FROM SE1010 se1 WITH (NOLOCK)
    LEFT JOIN SA1010 sa1 WITH (NOLOCK)
      ON sa1.A1_COD = se1.E1_CLIENTE AND sa1.A1_LOJA = se1.E1_LOJA
     AND sa1.D_E_L_E_T_ <> '*'
    WHERE se1.D_E_L_E_T_ <> '*'
      AND se1.E1_FILIAL = '01'
      AND se1.E1_SALDO > 0
      AND RTRIM(se1.E1_TIPO) NOT IN ('RA','NCC')
      -- SOMENTE Boleto Bancário (E1_FORMAPG='4'). Cobrança por WhatsApp só faz
      -- sentido p/ boleto; cartão/dinheiro/financiamento gerariam erro (decisão
      -- 20/08). Vale p/ a curadoria manual E p/ a automação (mesma fonte).
      AND RTRIM(se1.E1_FORMAPG) = '4'
      AND ${condVenc}
    ORDER BY se1.E1_VENCREA, se1.E1_CLIENTE`,
    params
  );
}

// Pega telefone do SA1: prefere celular (DDDCEL), fallback fixo (DDD+TEL).
// O DDD (A1_DDD e A1_DDDCEL) pode vir com 0 a esquerda no Protheus ("017") — strip.
function extrairTelefone(row, suri) {
  const dddCel = String(row.dddcel || '').replace(/\D/g, '').replace(/^0+/, '');
  if (dddCel) {
    const phone = suri.normalizePhone(dddCel);
    if (phone) return phone;
  }
  // fallback
  const ddd = String(row.ddd || '').replace(/\D/g, '').replace(/^0+/, '');
  const tel = String(row.tel_fixo || '').replace(/\D/g, '');
  if (ddd && tel) return suri.normalizePhone(ddd + tel);
  if (tel) return suri.normalizePhone(tel);
  return null;
}

// Monta os parametros do template conforme o tipo.
//   D-1: [nome, vencimento, nf, valor]    -> 4
//   D0:  [nome, nf, valor]                -> 3
//   D+3: [nome, nf, valor, vencimento]    -> 4
function montarParametros(tipo, row) {
  const nome  = String(row.cliente_nome || 'Cliente').trim();
  const venc  = fmtDataBR(row.vencimento);
  const nf    = row.numero || '—';
  const valor = fmtMoeda(row.saldo);
  switch (tipo) {
    case 'D-1': return [nome, venc, nf, valor];
    case 'D0':  return [nome, nf, valor];
    case 'D+3': return [nome, nf, valor, venc];
    default: return [];
  }
}

// Verifica flag automacao_ativa no PG.
async function automacaoAtiva(Pg) {
  const r = await Pg.connectAndQuery(
    `SELECT valor FROM tab_cobranca_whatsapp_config WHERE chave = 'automacao_ativa'`,
    {}
  );
  return r.length > 0 && String(r[0].valor).toLowerCase() === 'true';
}

// Roda o disparo completo (D-1, D0, D+3). Retorna stats.
// `force=true` ignora o flag (usado pelo botao manual).
async function rodarDisparo(app, { force = false } = {}) {
  const { Pg, Protheus, Suri } = app.services;
  const stats = { iniciado_em: new Date().toISOString(), totais: {} };

  if (!force && !(await automacaoAtiva(Pg))) {
    stats.skip = 'automacao desligada';
    console.log('[scheduler] cobranca-whatsapp: automacao desligada — pulando');
    return stats;
  }

  for (const cfg of TIPOS) {
    const tipoStat = { encontrados: 0, enviados: 0, erros: 0, sem_telefone: 0, ja_enviados: 0 };
    try {
      const titulos = await buscarTitulos(Protheus, cfg.delta, cfg.mode, cfg.deltaMax);
      tipoStat.encontrados = titulos.length;

      for (const t of titulos) {
        const phone = extrairTelefone(t, Suri);
        const parametros = montarParametros(cfg.tipo, t);

        // Se sem telefone: loga SEM_TELEFONE (idempotencia tambem evita re-loga)
        if (!phone) {
          await registrarEnvio(Pg, t, cfg.tipo, {
            status: 'SEM_TELEFONE', telefone: null, parametros, erro: 'Sem telefone valido em SA1'
          }).catch(() => { tipoStat.ja_enviados++; });
          tipoStat.sem_telefone++;
          continue;
        }

        // Tenta enviar
        const r = await Suri.enviarTemplate({ phone, tipo: cfg.tipo, parameters: parametros });

        try {
          await registrarEnvio(Pg, t, cfg.tipo, {
            status: r.ok ? 'OK' : 'ERRO',
            telefone: phone, parametros,
            wamid: r.wamid, erro: r.erro, response: r.raw
          });
          if (r.ok) tipoStat.enviados++;
          else tipoStat.erros++;
        } catch (e) {
          // unique violation = ja enviado hoje (idempotencia)
          if (String(e.message).match(/duplicate|unique/i)) {
            tipoStat.ja_enviados++;
          } else {
            console.error('[scheduler] erro ao logar envio:', e.message);
            tipoStat.erros++;
          }
        }
      }
    } catch (err) {
      console.error(`[scheduler] erro no disparo ${cfg.tipo}:`, err.message);
      tipoStat.erro_query = err.message;
    }
    stats.totais[cfg.tipo] = tipoStat;
    console.log(`[scheduler] ${cfg.tipo} (${cfg.desc}):`, tipoStat);
  }

  stats.terminado_em = new Date().toISOString();
  return stats;
}

async function registrarEnvio(Pg, titulo, tipo, info) {
  return Pg.connectAndQuery(`
    INSERT INTO tab_cobranca_whatsapp_envio (
      filial, prefixo, numero, parcela, cliente_cod, cliente_loja, cliente_nome,
      tipo, telefone, template_nome, template_id, parametros, valor_titulo, vencimento,
      status, wamid, erro, response_json
    ) VALUES (
      @filial, @prefixo, @numero, @parcela, @cliente_cod, @cliente_loja, @cliente_nome,
      @tipo, @telefone, @template_nome, @template_id, @parametros::jsonb,
      @valor_titulo, TO_DATE(@vencimento, 'YYYYMMDD'),
      @status, @wamid, @erro, @response_json::jsonb
    )`,
    {
      filial: titulo.filial, prefixo: titulo.prefixo, numero: titulo.numero,
      parcela: titulo.parcela || '',
      cliente_cod: titulo.cliente_cod, cliente_loja: titulo.cliente_loja,
      cliente_nome: titulo.cliente_nome,
      tipo, telefone: info.telefone,
      template_nome: tipo === 'D-1' ? 'cobrancalembreted1'
                   : tipo === 'D0'  ? 'cobrancavencimentod0'
                   : 'cobrancaatrasod3',
      template_id: null,  // app.services.Suri.TEMPLATES[tipo] — opcional, evita acoplamento
      parametros: JSON.stringify(info.parametros || []),
      valor_titulo: Number(titulo.saldo || 0),
      vencimento: titulo.vencimento,
      status: info.status,
      wamid: info.wamid || null,
      erro: info.erro || null,
      response_json: info.response ? JSON.stringify(info.response) : null
    }
  );
}

// Cron de alertas de contratos roda 30min antes do cobranca-whatsapp pra
// nao competir conexao Protheus/PG, e antes do horario comercial.
const CRON_CONTRATOS = '30 8 * * *';  // 08:30 todo dia

// Qualificação de Fornecedores: documentos regulatórios e requalificação anual, antes do
// expediente. ⚠️ cron em UTC (a VPS roda em UTC): 10:10 UTC = 07:10 de Brasília.
const CRON_QF_DOCUMENTOS = process.env.CRON_QF_DOCUMENTOS || '10 10 * * *';

// Snapshot de estoque -> tab_estoque_snapshot_mensal (refaz mes corrente).
// Madrugada pra nao concorrer com cobranca/contratos.
const CRON_ESTOQUE_SNAPSHOT = '0 3 * * *';  // 03:00 todo dia

// OP -> Pipefy: poll da view MURO.dbo.PIPEFYOP e criacao de cards.
// So roda se PIPEFY_TOKEN estiver no .env (servico fica dormente sem ele).
// Cadencia ENXUTA (economia de API do Pipefy): a cada 1h, 07h-20h em dias uteis
// (~14 runs/dia vs 96 antes). Antes era '*/15 * * * *' e amplificava qualquer churn.
const CRON_PIPEFY_OP = '0 7-20 * * 1-5';    // 07:00..20:00, de hora em hora, seg-sex

// SA1 (Protheus) -> database CLIENTES do Pipefy: cria os que faltam (represado
// pelo teto diário) e espelha mudanças. Dormente sem PIPEFY_CLIENTES_ATIVO=1
// (+ PIPEFY_TOKEN). Cada ciclo é limitado por PIPEFY_CLIENTES_TETO_CICLO/_TETO_DIA.
// Horário de BRASÍLIA (o job passa tz explícito; a VPS roda em UTC).
// 05/11/2026: backfill concluído → de hora em hora virou 2x/dia (08h e 13h, seg-sex),
// a pedido do usuário. Só cliente novo/alterado gera chamada ao Pipefy.
const CRON_PIPEFY_CLIENTES = process.env.CRON_PIPEFY_CLIENTES || '0 8,13 * * 1-5';

// Protheus (ACV/SB1/DA1) -> loja Shopify: cria os produtos que a ACV marcou e espelha
// mudança de preço. Dormente sem SHOPIFY_ATIVO=1 (+ SHOPIFY_SHOP/SHOPIFY_TOKEN), e com
// SHOPIFY_SIMULAR=1 o ciclo é dry-run. Uma vez por hora no comercial — preço de tabela
// não muda mais rápido que isso, e cada ciclo é limitado por SHOPIFY_TETO_CICLO/_DIA.
const CRON_SHOPIFY_PRODUTOS = '25 7-20 * * 1-5';  // :25, 07h-20h, seg-sex

// Pedidos das lojas Shopify (B2B e B2C) -> staging SZ6010. Cada loja tem seu gate:
// SHOPIFY_PEDIDOS_ATIVO / SHOPIFY_B2C_PEDIDOS_ATIVO (padrão desligado), mais SIMULAR e
// CORTE (ver services/shopifyPedidoCiclo.js). De 10 em 10 min, 06h-22h, todo dia: a loja
// vende no fim de semana e o pedido pago não deve esperar segunda.
const CRON_SHOPIFY_PEDIDOS = process.env.CRON_SHOPIFY_PEDIDOS || '*/10 6-22 * * *';

// Entrega × Datafrete (Garantia + pipe 304879138): entrega confirmada -> card p/
// CONCLUÍDO. Cada pipe tem seu gate no .env (ver services/pipefyGarantia.js);
// dormente sem ele (+ PIPEFY_TOKEN e DATAFRETE_SERVICES_KEY). De hora em hora
// em horário comercial (17/11/2026, a pedido do usuário; antes era de 30 em 30 min).
const CRON_GARANTIA_ENTREGA = '10 7-20 * * 1-5';

// RHP: reconcilia o link do PDF que o Zap externo deixou como "Erro no upload"
// (corrida de tempo — PDF chegou no OneDrive depois, sem retry). Dormente sem
// RHP_RECON_ATIVO=1 (+ PIPEFY_TOKEN e M365_*). Duas vezes por hora no horário
// comercial — a produção sobe o PDF ao longo do dia.
const CRON_RHP_RECON = '20,50 7-20 * * 1-5';

// Reservas de estoque vencidas (SC0010) -> libera B2_RESERVA. De hora em hora.
const CRON_RESERVAS_VENCIDAS = '15 * * * *';  // todo :15
// Kanban de Pedidos (Pós-Venda): copia as entregas da Datafrete para tab_nf_entrega
// a cada 30 min, janela de 7 dias. Só LEITURA na Datafrete. Dormente sem
// DATAFRETE_SERVICES_KEY; KANBAN_ENTREGAS_ATIVO=0 desliga.
const CRON_KANBAN_ENTREGAS = '5,35 6-22 * * *';

// Contador de chamadas à API do Pipefy (contrato de 10.000/mês): passa da memória
// para tab_pipefy_uso. Só grava se houve chamada.
const CRON_PIPEFY_USO = '*/10 * * * *';

// Gestão à Vista (TV + Visão Executiva): lê o Pipefy e grava o espelho no banco
// (tab_painel_pipefy_*, migration 142); as telas leem só do banco. Este cron é em
// horário de BRASÍLIA — o job passa tz explícito, então a VPS em UTC não o adianta.
// Padrão: 06h, 12h e 18h, seg-sex (3 leituras/dia; ~43 chamadas cada = ~2,8 mil/mês). Custo de cada uma
// em tab_painel_pipefy_sync.requisicoes. PAINEL_PIPEFY_ATIVO=0 desliga.
const CRON_PAINEL_PIPEFY = process.env.CRON_PAINEL_PIPEFY || '0 6,12,18 * * 1-5';
// Avisos aos gestores: a cada 15 min, 07h-20h de Brasília, dias úteis (o próprio job
// confere se está ligado, o dia e a hora do envio).
const CRON_PAINEL_AVISO = process.env.CRON_PAINEL_AVISO || '5,20,35,50 7-20 * * 1-5';

// NPS pós-venda: pedidos faturados (estatus 99) -> convite + WhatsApp. Comercial,
// de hora em hora (só roda com o módulo ATIVO + template Suri configurado).
const CRON_NPS_POSVENDA = '40 8-19 * * 1-5';  // :40, 08h-19h, seg-sex

// Pré-Expedição: pedidos que entraram na separação de estoque (estatus 50) ->
// WhatsApp de confirmação de recebimento. De hora em hora no horário comercial
// (só roda com o módulo ATIVO em tab_expedicao_config + SURI_TPL_EXPEDICAO).
const CRON_EXPEDICAO_AVISO = '50 7-20 * * 1-5';  // :50, 07h-20h, seg-sex

// SEFAZ DF-e: puxa NF-e recebidas direto da SEFAZ (mTLS A1), por NSU. De hora em
// hora (a SEFAZ limita a 1 consulta/h sem doc novo — cStat 656). Só roda com o
// certificado configurado (NFSE_CERT_PATH). SUBSTITUIU de vez o TOTVS Transmite.
const CRON_DFE = '25 * * * *';  // todo :25

// ADN NFS-e: puxa NOTAS DE SERVIÇO recebidas (Gnatus tomadora) do Ambiente de
// Dados Nacional (mTLS A1), por NSU. A cada 2h no horário comercial. Só roda com o
// certificado (NFSE_CERT_PATH) E com NFSE_ADN_ATIVO=1 (fica OFF até liberarem).
const CRON_NFSE_ADN = process.env.CRON_NFSE_ADN || '35 8-19/2 * * 1-5';  // :35, 08h-19h de 2 em 2h, seg-sex

// Portal do cliente: espelho completo de 2 em 2h (varre ~40 mil títulos no
// Protheus) e publicação curta a cada 10 min (é por ela que os pedidos de 2ª via
// do cliente voltam para a fila do financeiro).
// ⚠️ A VPS roda em UTC e o node não tem TZ definida, então todo cron deste
// arquivo é em UTC — 3 horas à frente do horário de Brasília. Os horários
// abaixo já estão convertidos: 10h-22h UTC = 07h-19h aqui.
const CRON_PORTAL_ESPELHO = process.env.CRON_PORTAL_ESPELHO || '40 10-22/2 * * 1-5';
const CRON_PORTAL_PEDIDOS = process.env.CRON_PORTAL_PEDIDOS || '*/10 10-23 * * *';

// Pix do portal. Dois ritmos diferentes e ambos CURTOS, por motivos diferentes:
//  · o cliente está com a tela aberta esperando o QR nascer — daí os 30s
//    (6 campos: o primeiro é segundo);
//  · depois de pagar, ele quer ver "pagamento confirmado", e o financeiro quer
//    saber que entrou dinheiro — daí a conciliação de 2 em 2 minutos.
const CRON_PORTAL_PIX = process.env.CRON_PORTAL_PIX || '*/30 * * * * *';
const CRON_PIX_CONCILIAR = process.env.CRON_PIX_CONCILIAR || '*/2 * * * *';
// Universidade · RH — espelho de cargos/colaboradores do Protheus + requisitos de treinamento.
// A VPS roda em UTC: '30 9 * * *' = 06:30 de Brasília (antes do expediente). Desliga com UNI_SYNC_ATIVO=0.
const CRON_UNI_SYNC = process.env.CRON_UNI_SYNC || '30 9 * * *';
// Chamados de TI: envia os e-mails que falharam ou ficaram na fila (services/chamadoEmail.js).
const CRON_CHAMADOS_EMAIL = process.env.CRON_CHAMADOS_EMAIL || '*/2 * * * *';
const CRON_VALIDADOR_FISCAL = '30 9 * * *';  // 06:30 de Brasília (a VPS roda em UTC)

// (Transmite REMOVIDO em 28/07/2026: o SEFAZ DF-e passou a ser a fonte da Visão 3
//  do Painel Fiscal, então o adapter, a tela e o token de sessão foram retirados.
//  O alerta por e-mail já havia saído em 07/2026.)

function start(app) {
  if (jobs.cobranca) jobs.cobranca.cancel();
  jobs.cobranca = schedule.scheduleJob(CRON_DIARIO, async () => {
    console.log('[scheduler] disparo cobranca-whatsapp iniciado:', new Date().toISOString());
    try {
      await rodarDisparo(app);
    } catch (err) {
      console.error('[scheduler] erro fatal no disparo cobranca:', err.message);
    }
  });
  console.log(`[scheduler] cobranca-whatsapp agendado: cron "${CRON_DIARIO}"`);

  // Contratos - alertas de vencimento (D-90/D-60/D-30 por email)
  if (jobs.contratos) jobs.contratos.cancel();
  jobs.contratos = schedule.scheduleJob(CRON_CONTRATOS, async () => {
    console.log('[scheduler] alertas de contrato iniciado:', new Date().toISOString());
    try {
      const ContratoAlertas = require('./contratoAlertas');
      const stats = await ContratoAlertas.rodarAlertas(app);
      console.log('[scheduler] alertas de contrato concluido:', stats);
    } catch (err) {
      console.error('[scheduler] erro nos alertas de contrato:', err.message);
    }
  });
  console.log(`[scheduler] contratos agendado: cron "${CRON_CONTRATOS}"`);

  // Qualificação de Fornecedores — documentos regulatórios vencendo/vencidos (PRO 7.3.7 5.10).
  // Dormente sem QF_ALERTAS_ATIVO=1: suspende fornecedor crítico com documento vencido.
  if (String(process.env.QF_ALERTAS_ATIVO || '') === '1') {
    if (jobs.qfDocumentos) jobs.qfDocumentos.cancel();
    jobs.qfDocumentos = schedule.scheduleJob(CRON_QF_DOCUMENTOS, async () => {
      try {
        const stats = await require('./qfAlertas').rodar(app);
        console.log('[scheduler] qf-documentos concluido:', stats);
      } catch (err) {
        console.error('[scheduler] erro em qf-documentos:', err.message);
      }
    });
    console.log(`[scheduler] qf-documentos agendado: cron "${CRON_QF_DOCUMENTOS}"`);
  } else {
    console.log('[scheduler] qf-documentos: QF_ALERTAS_ATIVO!=1 — não agendado');
  }

  // Estoque - snapshot mensal (refaz mes corrente)
  if (jobs.estoqueSnapshot) jobs.estoqueSnapshot.cancel();
  jobs.estoqueSnapshot = schedule.scheduleJob(CRON_ESTOQUE_SNAPSHOT, async () => {
    console.log('[scheduler] estoque-snapshot iniciado:', new Date().toISOString());
    try {
      const EstoqueSnapshot = require('./estoqueSnapshot');
      const stats = await EstoqueSnapshot.atualizar(app, { meses: 1 });
      console.log('[scheduler] estoque-snapshot concluido:', stats);
    } catch (err) {
      console.error('[scheduler] erro no estoque-snapshot:', err.message);
    }
  });
  console.log(`[scheduler] estoque-snapshot agendado: cron "${CRON_ESTOQUE_SNAPSHOT}"`);

  // OP -> Pipefy (poll PIPEFYOP -> cards). Dormente sem PIPEFY_TOKEN.
  if (jobs.pipefyOp) jobs.pipefyOp.cancel();
  jobs.pipefyOp = schedule.scheduleJob(CRON_PIPEFY_OP, async () => {
    try {
      const PipefyOp = require('./pipefyOp');
      if (!PipefyOp.disponivel()) return;   // sem token, nao faz nada (nem loga)
      await PipefyOp.sincronizar(app.services, 'CRON');
    } catch (err) {
      console.error('[scheduler] erro no pipefy-op:', err.message);
    }
  });
  console.log(`[scheduler] pipefy-op agendado: cron "${CRON_PIPEFY_OP}"`);

  // SA1 -> Pipefy CLIENTES (espelho de clientes). Dormente sem PIPEFY_CLIENTES_ATIVO=1.
  if (jobs.pipefyClientes) jobs.pipefyClientes.cancel();
  jobs.pipefyClientes = schedule.scheduleJob({ rule: CRON_PIPEFY_CLIENTES, tz: 'America/Sao_Paulo' }, async () => {
    try {
      const PipefyClientes = require('./pipefyClientes');
      if (!PipefyClientes.disponivel()) return;   // sem gate/token: silêncio
      const r = await PipefyClientes.sincronizar(app.services, 'CRON');
      if (r.criados > 0 || r.adotados > 0 || r.atualizados > 0 || r.erros > 0) console.log('[scheduler] pipefy-clientes:', JSON.stringify({ criados: r.criados, adotados: r.adotados, atualizados: r.atualizados, erros: r.erros, faltando: r.faltandoAntes }));
    } catch (err) {
      console.error('[scheduler] erro no pipefy-clientes:', err.message);
    }
  });
  console.log(`[scheduler] pipefy-clientes agendado: cron "${CRON_PIPEFY_CLIENTES}" (America/Sao_Paulo)`);

  // Protheus -> Shopify (espelho de produtos). Dormente sem SHOPIFY_ATIVO=1 + token.
  if (jobs.shopifyProdutos) jobs.shopifyProdutos.cancel();
  jobs.shopifyProdutos = schedule.scheduleJob(CRON_SHOPIFY_PRODUTOS, async () => {
    try {
      const ShopifyProdutos = require('./shopifyProdutos');
      if (!ShopifyProdutos.disponivel()) return;   // sem gate/token: silêncio
      const r = await ShopifyProdutos.sincronizar(app.services, 'CRON');
      if (r.criados > 0 || r.atualizados > 0 || r.arquivados > 0 || r.erros > 0) {
        console.log('[scheduler] shopify-produtos:', JSON.stringify({ criados: r.criados, atualizados: r.atualizados, arquivados: r.arquivados, erros: r.erros, simulado: r.simulado }));
      }
    } catch (err) {
      console.error('[scheduler] erro no shopify-produtos:', err.message);
    }
  });
  console.log(`[scheduler] shopify-produtos agendado: cron "${CRON_SHOPIFY_PRODUTOS}"`);

  // Pedidos Shopify -> SZ6010, uma rodada por loja ligada. Desligada: silêncio.
  if (jobs.shopifyPedidos) jobs.shopifyPedidos.cancel();
  jobs.shopifyPedidos = schedule.scheduleJob({ rule: CRON_SHOPIFY_PEDIDOS, tz: 'America/Sao_Paulo' }, async () => {
    const Ciclo = require('./shopifyPedidoCiclo');
    for (const loja of require('./shopifyApi').LOJAS) {
      try {
        if (!Ciclo.config(loja).ativo) continue;
        const r = await Ciclo.rodar(app.services, loja);
        if (r.pulado) console.log(`[scheduler] shopify-pedidos ${loja}: ${r.pulado}`);
        else if (r.novos.length || r.erros.length || r.envio?.enviados) {
          console.log(`[scheduler] shopify-pedidos ${loja}:`, JSON.stringify({ novos: r.novos.length, erros: r.erros, envio: r.envio, simular: r.simular }));
        }
      } catch (err) {
        console.error(`[scheduler] erro no shopify-pedidos ${loja}:`, err.message);
      }
    }
  });
  console.log(`[scheduler] shopify-pedidos agendado: cron "${CRON_SHOPIFY_PEDIDOS}" (America/Sao_Paulo)`);

  // Garantia × Datafrete (entrega -> CONCLUÍDO). Dormente sem os gates do .env.
  if (jobs.garantiaEntrega) jobs.garantiaEntrega.cancel();
  jobs.garantiaEntrega = schedule.scheduleJob(CRON_GARANTIA_ENTREGA, async () => {
    try {
      const PipefyGarantia = require('./pipefyGarantia');
      if (!PipefyGarantia.disponivel()) return;   // inativo/sem credenciais: silêncio
      const r = await PipefyGarantia.executar(app, 'CRON');
      if (r.cards > 0 || r.erros > 0) console.log('[scheduler] garantia-entrega:', JSON.stringify(r));
    } catch (err) {
      console.error('[scheduler] erro no garantia-entrega:', err.message);
    }
  });
  console.log(`[scheduler] garantia-entrega agendado: cron "${CRON_GARANTIA_ENTREGA}"`);

  // Kanban de Pedidos × Datafrete: mantém o cache de entregas que alimenta a coluna
  // "Entregue". Falha fica registrada em tab_nf_entrega_sync e o painel avisa.
  if (jobs.kanbanEntregas) jobs.kanbanEntregas.cancel();
  if (String(process.env.KANBAN_ENTREGAS_ATIVO || '1') !== '0') {
    jobs.kanbanEntregas = schedule.scheduleJob(CRON_KANBAN_ENTREGAS, async () => {
      try {
        const Kanban = require('./kanbanPedidos');
        const r = await Kanban.sincronizarEntregas(app, { dias: 7 });
        if (!r.ok && r.motivo !== 'DATAFRETE_SERVICES_KEY ausente') console.warn('[scheduler] kanban-entregas:', r.motivo);
      } catch (err) {
        console.error('[scheduler] erro no kanban-entregas:', err.message);
      }
    });
    console.log(`[scheduler] kanban-entregas agendado: cron "${CRON_KANBAN_ENTREGAS}"`);
  }

  // Consumo do Pipefy: grava o que as rotinas contaram desde o último flush.
  if (jobs.pipefyUso) jobs.pipefyUso.cancel();
  jobs.pipefyUso = schedule.scheduleJob(CRON_PIPEFY_USO, async () => {
    try {
      await require('./pipefyMetrica').flush(app);
    } catch (err) {
      console.error('[scheduler] erro no pipefy-uso:', err.message);
    }
  });
  console.log(`[scheduler] pipefy-uso agendado: cron "${CRON_PIPEFY_USO}"`);

  // Gestão à Vista: espelho do Pipefy no banco. Dormente sem PIPEFY_TOKEN.
  if (jobs.painelPipefy) jobs.painelPipefy.cancel();
  if (String(process.env.PAINEL_PIPEFY_ATIVO || '1') !== '0') {
    const PipefyPainel = require('./pipefyPainel');
    jobs.painelPipefy = schedule.scheduleJob({ rule: CRON_PAINEL_PIPEFY, tz: 'America/Sao_Paulo' }, async () => {
      try {
        if (!PipefyPainel.disponivel()) return;   // sem token: silêncio
        const r = await PipefyPainel.sincronizar(app.services.Pg, 'CRON');
        console.log('[scheduler] painel-pipefy:', JSON.stringify(r));
      } catch (err) {
        console.error('[scheduler] erro no painel-pipefy:', err.message);
      }
    });
    PipefyPainel.definirAgenda(jobs.painelPipefy);   // a tela mostra a próxima leitura
    console.log(`[scheduler] painel-pipefy agendado: cron "${CRON_PAINEL_PIPEFY}" (America/Sao_Paulo)`);
  }

  // Avisos semanais aos gestores (Gestão à Vista, migration 162). O job roda a cada
  // 15 min e decide sozinho: com o aviso DESLIGADO na tela (padrão) não faz nada; no
  // dia do envio gera e manda os avisos depois da hora configurada, se houver
  // leitura do Pipefy do dia; no dia do lembrete, o lembrete. Horário de BRASÍLIA.
  // PAINEL_AVISO_JOB=0 nem agenda.
  if (jobs.painelAviso) jobs.painelAviso.cancel();
  if (String(process.env.PAINEL_AVISO_JOB || '1') !== '0') {
    jobs.painelAviso = schedule.scheduleJob({ rule: CRON_PAINEL_AVISO, tz: 'America/Sao_Paulo' }, async () => {
      try {
        const r = await require('./painelAvisoGravar').executar(app);
        const fezAlgo = r.gerados || r.envio || r.lembretes || (r.promessas && r.promessas.mudaram);
        if (!r.desligado && fezAlgo) console.log('[scheduler] painel-aviso:', JSON.stringify(r));
      } catch (err) {
        console.error('[scheduler] erro no painel-aviso:', err.message);
      }
    });
    console.log(`[scheduler] painel-aviso agendado: cron "${CRON_PAINEL_AVISO}" (America/Sao_Paulo; envia só se ligado na tela)`);
  }

  // RHP × OneDrive: conserta o link do PDF que o Zap externo deixou como "Erro no
  // upload" (corrida de tempo). Dormente sem RHP_RECON_ATIVO=1 (+ PIPEFY_TOKEN e M365_*).
  if (jobs.rhpRecon) jobs.rhpRecon.cancel();
  jobs.rhpRecon = schedule.scheduleJob(CRON_RHP_RECON, async () => {
    try {
      const RhpRecon = require('./rhpReconciliar');
      if (!RhpRecon.disponivel()) return;   // inativo/sem credenciais: silêncio
      const r = await RhpRecon.executar(app, 'CRON');
      if (r.corrigidos > 0 || r.ausentes > 0 || r.erros > 0) console.log('[scheduler] rhp-recon:', JSON.stringify(r));
    } catch (err) {
      console.error('[scheduler] erro no rhp-recon:', err.message);
    }
  });
  console.log(`[scheduler] rhp-recon agendado: cron "${CRON_RHP_RECON}"`);

  // Reservas de estoque VENCIDAS -> devolve o saldo a B2_RESERVA e remove da
  // SC0010 (regra do sistema antigo: 2 dias apos a validade). A intranet antiga
  // fazia essa limpeza a cada consulta de disponibilidade; aqui roda de hora em
  // hora (a janela de 2 dias torna o lag irrelevante e evita escrita a cada read).
  if (jobs.reservasVencidas) jobs.reservasVencidas.cancel();
  jobs.reservasVencidas = schedule.scheduleJob(CRON_RESERVAS_VENCIDAS, async () => {
    try {
      const Reserva = require('./protheusReserva');
      const { removidas } = await Reserva.limparVencidas(app.services.Protheus);
      if (removidas > 0) console.log(`[scheduler] reservas-vencidas: ${removidas} reserva(s) expirada(s) liberada(s)`);
    } catch (err) {
      console.error('[scheduler] erro em reservas-vencidas:', err.message);
    }
  });
  console.log(`[scheduler] reservas-vencidas agendado: cron "${CRON_RESERVAS_VENCIDAS}"`);

  // NPS pós-venda: dispara pesquisa dos pedidos faturados (estatus 99). Dormente
  // até o CX ligar (tab_nps_config.ativo) + configurar o template Suri (SURI_TPL_NPS).
  if (jobs.npsPosvenda) jobs.npsPosvenda.cancel();
  jobs.npsPosvenda = schedule.scheduleJob(CRON_NPS_POSVENDA, async () => {
    try {
      const NPS = require('./npsPosvenda');
      const stats = await NPS.processarFaturados(app);
      if (stats && (stats.criados || stats.enviados)) console.log('[scheduler] nps-posvenda:', JSON.stringify(stats));
      const lb = await NPS.processarLembretes(app);
      if (lb && lb.enviados) console.log('[scheduler] nps-lembretes:', JSON.stringify(lb));
    } catch (err) {
      console.error('[scheduler] erro no nps-posvenda:', err.message);
    }
  });
  console.log(`[scheduler] nps-posvenda agendado: cron "${CRON_NPS_POSVENDA}"`);

  // Pré-Expedição: avisa o cliente que o pedido entrou em separação (estatus 50).
  // Dormente até ativar (tab_expedicao_config.ativo) + configurar SURI_TPL_EXPEDICAO.
  if (jobs.expedicaoAviso) jobs.expedicaoAviso.cancel();
  jobs.expedicaoAviso = schedule.scheduleJob(CRON_EXPEDICAO_AVISO, async () => {
    try {
      const ExpAviso = require('./expedicaoAviso');
      const stats = await ExpAviso.processar(app);
      if (stats && (stats.criados || stats.enviados)) console.log('[scheduler] expedicao-aviso:', JSON.stringify(stats));
    } catch (err) {
      console.error('[scheduler] erro no expedicao-aviso:', err.message);
    }
  });
  console.log(`[scheduler] expedicao-aviso agendado: cron "${CRON_EXPEDICAO_AVISO}"`);

  // SEFAZ DF-e — ingestão de NF-e recebidas (só liga com o A1 configurado).
  //
  // DFE_ATIVO=0 desliga SÓ esta ingestão, sem tocar na emissão de NFS-e nem no ADN —
  // os três dividem o mesmo certificado A1, então o NFSE_CERT_PATH não serve de chave.
  // Existe porque o NFeDistribuicaoDFe aceita UM consumidor por CNPJ: se o Transmite
  // (ou qualquer outro) estiver puxando o mesmo cursor de NSU, os dois se atrapalham e
  // a SEFAZ devolve 656 "Consumo Indevido". Default LIGADO: ausência da var não muda nada.
  if (jobs.dfe) jobs.dfe.cancel();
  const dfeAtivo = String(process.env.DFE_ATIVO ?? '1').trim() !== '0';
  if (String(process.env.NFSE_CERT_PATH || '').trim() && dfeAtivo) {
    jobs.dfe = schedule.scheduleJob(CRON_DFE, async () => {
      try {
        const Dfe = require('./sefazDfe');
        const r = await Dfe.ingerir(app);
        if (r && (r.novos || (r.cStat && r.cStat !== '137'))) console.log('[scheduler] sefaz-dfe:', JSON.stringify(r));
      } catch (err) {
        console.error('[scheduler] erro no sefaz-dfe:', err.message);
      }
    });
    console.log(`[scheduler] sefaz-dfe agendado: cron "${CRON_DFE}"`);
  } else if (!dfeAtivo) {
    console.log('[scheduler] sefaz-dfe: DESLIGADO por DFE_ATIVO=0 — nao agendado');
  } else {
    console.log('[scheduler] sefaz-dfe: NFSE_CERT_PATH ausente — não agendado');
  }

  // ADN NFS-e — ingestão de NOTAS DE SERVIÇO recebidas (só liga com A1 + flag).
  if (jobs.nfseAdn) jobs.nfseAdn.cancel();
  if (String(process.env.NFSE_CERT_PATH || '').trim() && String(process.env.NFSE_ADN_ATIVO || '') === '1') {
    jobs.nfseAdn = schedule.scheduleJob(CRON_NFSE_ADN, async () => {
      try {
        const Adn = require('./nfseDistribuicaoAdn');
        const r = await Adn.ingerir(app);
        if (r && r.novos) console.log('[scheduler] nfse-adn:', JSON.stringify(r));
      } catch (err) {
        console.error('[scheduler] erro no nfse-adn:', err.message);
      }
    });
    console.log(`[scheduler] nfse-adn agendado: cron "${CRON_NFSE_ADN}"`);
  } else {
    console.log('[scheduler] nfse-adn: NFSE_CERT_PATH ausente ou NFSE_ADN_ATIVO!=1 — não agendado');
  }

  // Portal do cliente — dois ritmos, porque as duas coisas custam MUITO diferente.
  //
  // O espelho completo varre ~40 mil títulos no Protheus: roda de 2 em 2 horas,
  // no horário comercial DAQUI (o cron é em UTC, ver CRON_PORTAL_ESPELHO), que
  // é quando entram baixas e retornos do banco.
  //
  // A publicação sozinha é barata e é por ela que os pedidos de 2ª via do
  // cliente chegam na fila do financeiro (a resposta da publicação é o único
  // caminho de volta). A cada 10 minutos o cliente não fica esperando.
  if (jobs.portalEspelho) jobs.portalEspelho.cancel();
  if (jobs.portalPedidos) jobs.portalPedidos.cancel();
  if (String(process.env.PORTAL_URL || '').trim() && String(process.env.PORTAL_TOKEN || '').trim()) {
    jobs.portalEspelho = schedule.scheduleJob(CRON_PORTAL_ESPELHO, async () => {
      try {
        const Portal = require('./portalEspelho');
        const r = await Portal.rodar(app, { por: null });
        console.log('[scheduler] portal-espelho:', JSON.stringify({
          titulos: r.titulos, enviados: r.enviados, pdfs: r.pdfs_enviados,
          pedidos: r.solicitacoes_recebidas, status: r.status, erro: r.erro
        }));
      } catch (err) {
        console.error('[scheduler] erro no portal-espelho:', err.message);
      }
    });
    jobs.portalPedidos = schedule.scheduleJob(CRON_PORTAL_PEDIDOS, async () => {
      try {
        const Portal = require('./portalEspelho');
        const r = await Portal.publicar(app);
        if (r.enviados || r.pdfs_enviados || r.solicitacoes_recebidas) {
          console.log('[scheduler] portal-pedidos:', JSON.stringify(r));
        }
      } catch (err) {
        console.error('[scheduler] erro no portal-pedidos:', err.message);
      }
    });
    // Passada curta do Pix: leva o QR recém-criado e traz os pedidos novos. É
    // ela que faz o cliente esperar segundos, e não o ciclo de 10 minutos.
    jobs.portalPix = schedule.scheduleJob(CRON_PORTAL_PIX, async () => {
      if (jobs._pixRodando) return;        // uma passada por vez: 30s é curto
      jobs._pixRodando = true;
      try {
        const Portal = require('./portalEspelho');
        const r = await Portal.publicarPix(app);
        if (r.pix_criados || r.pix_enviados) console.log('[scheduler] portal-pix:', JSON.stringify(r));
      } catch (err) {
        console.error('[scheduler] erro no portal-pix:', err.message);
      } finally {
        jobs._pixRodando = false;
      }
    });
    console.log(`[scheduler] portal-espelho agendado: cron "${CRON_PORTAL_ESPELHO}" · pedidos "${CRON_PORTAL_PEDIDOS}" · pix "${CRON_PORTAL_PIX}"`);
  } else {
    console.log('[scheduler] portal do cliente: PORTAL_URL/PORTAL_TOKEN ausentes — não agendado');
  }

  // Conciliação dos Pix recebidos: pergunta ao BB quais caíram e casa pelo
  // txid. É o caminho que dispensa webhook — nenhuma porta da internet precisa
  // alcançar a intranet.
  if (jobs.chamadosEmail) jobs.chamadosEmail.cancel();
  jobs.chamadosEmail = schedule.scheduleJob(CRON_CHAMADOS_EMAIL, async () => {
    try {
      const r = await require('./chamadoEmail').processar(app.services.Pg);
      if (r.enviados || r.falhas) console.log('[scheduler] chamados-email:', JSON.stringify(r));
    } catch (err) {
      console.error('[scheduler] erro no chamados-email:', err.message);
    }
  });

  if (jobs.pixConciliar) jobs.pixConciliar.cancel();
  const BBPix = require('./bbPix');
  if (BBPix.configurado()) {
    jobs.pixConciliar = schedule.scheduleJob(CRON_PIX_CONCILIAR, async () => {
      if (jobs._conciliando) return;
      jobs._conciliando = true;
      try {
        const Pix = require('./pixCobranca');
        const r = await Pix.conciliar(app);
        if (r.novos) console.log('[scheduler] pix-conciliar:', JSON.stringify(r));
        await Pix.expirarVencidas(app);
      } catch (err) {
        console.error('[scheduler] erro no pix-conciliar:', err.message);
      } finally {
        jobs._conciliando = false;
      }
    });
    console.log(`[scheduler] pix-conciliar agendado: cron "${CRON_PIX_CONCILIAR}"${BBPix.simulando() ? ' (SIMULADO)' : ''}`);
  } else {
    console.log('[scheduler] pix: BB não configurado — não agendado');
  }

  // Universidade · RH — sincronização diária com o Protheus (só leitura no ERP).
  if (jobs.uniSync) jobs.uniSync.cancel();
  if (String(process.env.UNI_SYNC_ATIVO || '1') !== '0') {
    jobs.uniSync = schedule.scheduleJob(CRON_UNI_SYNC, async () => {
      try {
        const r = await require('./universidadeRh').sincronizar(app, { origem: 'agendado' });
        console.log('[scheduler] universidade-sync:', JSON.stringify({
          ativos: r.colaboradores.ativos, admissoes: r.colaboradores.admissoes,
          mudancasCargo: r.colaboradores.mudancasCargo, desligamentos: r.colaboradores.desligamentos,
          requisitosNovos: r.requisitos.novos
        }));
      } catch (err) {
        console.error('[scheduler] erro no universidade-sync:', err.message);
      }
    });
    console.log(`[scheduler] universidade-sync agendado: cron "${CRON_UNI_SYNC}"`);
  } else {
    console.log('[scheduler] universidade-sync: UNI_SYNC_ATIVO=0 — não agendado');
  }

  // Fiscal — carga diária do Validador da Reforma (só leitura no ERP).
  if (jobs.validadorFiscal) jobs.validadorFiscal.cancel();
  if (String(process.env.VALIDADOR_FISCAL_ATIVO || '1') !== '0') {
    jobs.validadorFiscal = schedule.scheduleJob(CRON_VALIDADOR_FISCAL, async () => {
      const r = await require('./validadorFiscal').iniciarCarga(app, { origem: 'agendado' }).fim;
      if (r.ok) console.log('[scheduler] validador-fiscal: carga concluída');
      else console.error('[scheduler] validador-fiscal falhou:', r.erro);
    });
    console.log(`[scheduler] validador-fiscal agendado: cron "${CRON_VALIDADOR_FISCAL}"`);
  } else {
    console.log('[scheduler] validador-fiscal: VALIDADOR_FISCAL_ATIVO=0 — não agendado');
  }
}

function stop() {
  Object.values(jobs).forEach(j => j && j.cancel());
}

module.exports = {
  start, stop, rodarDisparo,
  // helpers expostos pra serem reusados por endpoints (preview/enviar manual)
  buscarTitulos, extrairTelefone, montarParametros, registrarEnvio,
  TIPOS, fmtDataBR, fmtMoeda
};
