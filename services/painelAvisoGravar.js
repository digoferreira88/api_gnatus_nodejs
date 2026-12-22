// services/painelAvisoGravar.js — avisos semanais aos gestores (migration 162):
// monta o aviso de cada gestor a partir do ciclo dos cards (migration 161), envia
// pela Suri, manda o lembrete, acompanha as promessas e serve a página pessoal.
// As regras ficam em services/painelAviso.js; aqui só banco e envio.
//
// Job (services/scheduler.js, a cada 15 min nos dias úteis): executar(). Com
// avisoAtivo = false não faz nada. No dia do envio, a partir da hora configurada,
// exige uma leitura completa do Pipefy do mesmo dia. Reexecutar não duplica: um
// aviso por (ciclo, gestor) e o envio reserva a linha (PENDENTE -> ENVIANDO)
// antes de chamar a Suri. Aviso que ficou em ERRO só sai de novo pelo "reenviar"
// da tela de configuração.

const crypto = require('crypto');
const A = require('./painelAviso');
const Regua = require('./painelRegua');

const trim = A.trim;
const BASE_PUBLICA = () => (process.env.PAINEL_AVISO_BASE_URL || process.env.NPS_BASE_URL || 'https://intranew.gnatus.com.br').replace(/\/$/, '');
const linkDo = (token) => `${BASE_PUBLICA()}/aviso/${token}`;
const horaEm = (agora) => new Date(new Date(agora).getTime() - 3 * 3600e3).toISOString().slice(11, 16);   // HH:MM de Brasília
const DIA_RE = /^\d{4}-\d{2}-\d{2}$/;
const HORA_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

// ---------- configuração ----------
const PADRAO = { avisoDia: 1, avisoHora: '08:00', primeiroEnvio: '2027-01-04', reguaInicio: '2026-12-01' };

async function lerConfig(Pg) {
  const rows = await Pg.connectAndQuery(`SELECT chave, valor FROM tab_painel_aviso_config`, {});
  const m = new Map(rows.map(r => [trim(r.chave), r.valor]));
  const dia = (k) => (DIA_RE.test(m.get(k) || '') ? m.get(k) : PADRAO[k]);
  const avisoDia = Number(m.get('avisoDia'));
  return {
    ativo: m.get('avisoAtivo') === true,
    avisoDia: avisoDia >= 1 && avisoDia <= 5 ? avisoDia : PADRAO.avisoDia,
    avisoHora: HORA_RE.test(m.get('avisoHora') || '') ? m.get('avisoHora') : PADRAO.avisoHora,
    primeiroEnvio: dia('primeiroEnvio'),
    reguaInicio: dia('reguaInicio'),
    feriados: Array.isArray(m.get('feriados')) ? m.get('feriados').filter(d => DIA_RE.test(d)) : [],
    templates: m.get('templates') && typeof m.get('templates') === 'object' ? m.get('templates') : {}
  };
}

async function gravarChave(Pg, chave, valor, por = null) {
  await Pg.connectAndQuery(`
    INSERT INTO tab_painel_aviso_config (chave, valor, atualizado_por, atualizado_em)
    VALUES (@chave, @valor::jsonb, @por, NOW())
    ON CONFLICT (chave) DO UPDATE SET valor = EXCLUDED.valor, atualizado_por = EXCLUDED.atualizado_por, atualizado_em = NOW()`,
  { chave, valor: JSON.stringify(valor), por });
}

// Valida tudo antes de gravar qualquer coisa. Devolve { ok, erro?, config }.
async function salvarConfig(Pg, campos = {}, por = null) {
  const novo = {};
  if ('ativo' in campos) novo.avisoAtivo = campos.ativo === true;
  if ('avisoDia' in campos) {
    const d = Number(campos.avisoDia);
    if (!(d >= 1 && d <= 5)) return { ok: false, erro: 'Dia do envio deve ser de segunda a sexta.' };
    novo.avisoDia = d;
  }
  if ('avisoHora' in campos) {
    const h = trim(campos.avisoHora);
    if (!HORA_RE.test(h) || h < '07:00' || h > '19:00') return { ok: false, erro: 'Hora do envio deve ficar entre 07:00 e 19:00.' };
    novo.avisoHora = h;
  }
  for (const k of ['primeiroEnvio', 'reguaInicio']) {
    if (k in campos) {
      const d = trim(campos[k]);
      if (!DIA_RE.test(d)) return { ok: false, erro: `Data inválida: ${k}.` };
      novo[k] = d;
    }
  }
  if ('feriados' in campos) {
    const lista = (Array.isArray(campos.feriados) ? campos.feriados : String(campos.feriados || '').split(/[\s,;]+/))
      .map(trim).filter(Boolean);
    const ruim = lista.find(d => !DIA_RE.test(d));
    if (ruim) return { ok: false, erro: `Feriado inválido: ${ruim} (use AAAA-MM-DD).` };
    novo.feriados = [...new Set(lista)].sort();
  }
  for (const [k, v] of Object.entries(novo)) await gravarChave(Pg, k, v, por);
  return { ok: true, config: await lerConfig(Pg) };
}

// ---------- leitura do Pipefy ----------
// Última leitura completa e sem falha geral do dia (Brasília). Processo que falhou
// nela continua com os cards da leitura anterior: vem em pipesComErro, com a data
// da última leitura boa dele.
async function leituraDoDia(Pg, dia) {
  const rows = await Pg.connectAndQuery(`
    SELECT inicio, pipes_com_erro FROM tab_painel_pipefy_sync
     WHERE completa AND fim IS NOT NULL AND erro IS NULL
       AND (inicio AT TIME ZONE 'America/Sao_Paulo')::date = @dia::date
     ORDER BY inicio DESC`, { dia });
  if (!rows.length) return null;
  const nomes = rows[0].pipes_com_erro || [];
  const pipes = nomes.length ? await Pg.connectAndQuery(
    `SELECT pipe_id, nome, cards_em FROM tab_painel_pipefy_pipe WHERE nome = ANY(@nomes::text[])`, { nomes }) : [];
  return {
    lidoEm: rows[0].inicio,
    depoisDas12: rows.some(r => horaEm(r.inicio) >= '12:00'),
    pipesComErro: pipes.map(p => ({ id: trim(p.pipe_id), nome: trim(p.nome), dadosDe: p.cards_em ? A.ddmm(A.diaEm(p.cards_em)) : null }))
  };
}

async function ultimaLeitura(Pg) {
  const [r] = await Pg.connectAndQuery(`
    SELECT inicio FROM tab_painel_pipefy_sync WHERE completa AND fim IS NOT NULL AND erro IS NULL ORDER BY inicio DESC LIMIT 1`, {});
  return r ? { lidoEm: r.inicio, depoisDas12: true, pipesComErro: [] } : null;
}

// ---------- o que o aviso precisa ----------
async function carregarBase(Pg, { cfg, ciclo, agora, periodos }) {
  const inicio = Regua.inicioDaRegua(cfg.reguaInicio);
  const mes1 = `${ciclo.slice(0, 7)}-01`;
  const [gestores, setoresUsr, ciclos, eventos, naFase, foto, promessas, setores] = await Promise.all([
    Pg.connectAndQuery(`
      SELECT g.record_id, g.nome, g.whatsapp, array_agg(s.nome ORDER BY s.nome) AS setores
        FROM tab_painel_gestor g
        JOIN tab_painel_setor_gestor sg ON sg.gestor_id = g.record_id
        JOIN tab_painel_setor s ON s.id = sg.setor_id
       WHERE g.no_pipefy
       GROUP BY g.record_id, g.nome, g.whatsapp
       ORDER BY g.record_id`, {}),
    Pg.connectAndQuery(`SELECT u.usuario_nome, s.nome AS setor FROM tab_painel_usuario_setor u JOIN tab_painel_setor s ON s.id = u.setor_id`, {}),
    Pg.connectAndQuery(`SELECT * FROM tab_painel_card_ciclo WHERE criado_em >= @inicio`, { inicio }),
    Pg.connectAndQuery(`SELECT card_id, tipo, em, para, responsaveis FROM tab_painel_card_evento WHERE em >= @de`, { de: periodos.atual.de }),
    Pg.connectAndQuery(`SELECT card_id, na_fase_desde FROM tab_painel_pipefy_card WHERE na_fase_desde IS NOT NULL`, {}),
    Pg.connectAndQuery(`
      SELECT chave, abertos, no_prazo FROM tab_painel_regua_dia
       WHERE tipo = 'setor' AND dia = (SELECT MAX(dia) FROM tab_painel_regua_dia WHERE tipo = 'setor' AND dia < @mes1::date)`, { mes1 }),
    Pg.connectAndQuery(`SELECT * FROM tab_painel_aviso_promessa WHERE NOT teste AND status IN ('ABERTA', 'VENCEU', 'REPASSADA')`, {}),
    Pg.connectAndQuery(`SELECT nome FROM tab_painel_setor ORDER BY ordem, id`, {})
  ]);
  return {
    inicio, gestores, ciclos, eventos, promessas,
    setorPorUsuario: new Map(setoresUsr.map(r => [trim(r.usuario_nome), trim(r.setor)])),
    naFaseDesde: new Map(naFase.map(r => [trim(r.card_id), r.na_fase_desde])),
    fotoAnterior: new Map(foto.map(f => [trim(f.chave), f])),
    setores: setores.map(s => trim(s.nome)),
    agora
  };
}

// Números e lista de um gestor: o que fica guardado em tab_painel_aviso.dados
function montarDados({ base, gestor, setores, periodos, tipo, mesRef, ciclo, leitura, anteriores }) {
  const comErro = leitura.pipesComErro.filter(p => base.ciclos.some(c => trim(c.pipe_id) === p.id && A.aberto(c)
    && A.setoresDoCard(c, base.setorPorUsuario).some(s => setores.includes(s))));
  const num = (ss) => A.numerosDoSetor({ setores: ss, ciclos: base.ciclos, eventos: base.eventos, setorPorUsuario: base.setorPorUsuario,
    periodos, fotoAnterior: base.fotoAnterior, inicio: base.inicio });
  const cards = A.escolherCards({
    setores, ciclos: base.ciclos, setorPorUsuario: base.setorPorUsuario, naFaseDesde: base.naFaseDesde,
    promessas: base.promessas.filter(p => p.acao !== 'REPASSAR'), repasses: base.promessas.filter(p => p.acao === 'REPASSAR'),
    pipesComErro: new Set(comErro.map(p => p.id)), agora: base.agora
  });
  return {
    versao: 1, tipo, ciclo, mesRef,
    geradoEm: new Date(base.agora).toISOString(), lidoEm: new Date(leitura.lidoEm).toISOString(),
    periodo: { atual: periodos.atual.rotulo, anterior: periodos.anterior.rotulo },
    total: num(setores),
    setores: setores.map(s => ({ setor: s, ...num([s]) })),
    cards,
    assumiu: anteriores ? A.resumoAssumido(anteriores) : null,
    avisos: comErro.map(p => `processo ${p.nome} com dados de ${p.dadosDe || '?'}`)
  };
}

const novoToken = () => crypto.randomBytes(18).toString('base64url');

async function inserirAviso(Pg, { ciclo, tipo, mesRef, gestor, whatsapp, setores, dados, lidoEm, teste }) {
  return Pg.withTransaction(async (cli) => {
    const { rows } = await cli.query(`
      INSERT INTO tab_painel_aviso (ciclo, tipo, mes_ref, gestor_id, gestor_nome, whatsapp, setores, token, teste, dados, lido_em, status)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
      ON CONFLICT (ciclo, gestor_id) WHERE NOT teste DO NOTHING
      RETURNING id, token`,
    [ciclo, tipo, mesRef, trim(gestor.record_id), trim(gestor.nome), whatsapp, setores, novoToken(), teste, JSON.stringify(dados), lidoEm,
      whatsapp ? 'PENDENTE' : 'SEM_WHATSAPP']);
    if (!rows.length) return null;
    const id = rows[0].id;
    const cards = dados.cards.map((c, i) => ({
      aviso_id: id, card_id: c.cardId, pipe_id: c.pipeId, titulo: c.titulo, setor: c.setor, situacao: c.situacao === 'EXPIRADO' ? 'EXPIRADO' : 'ATRASADO',
      dias: c.dias, fase_id: c.faseId, responsaveis: c.responsaveis, repasse_de: c.repasseDe, repassado_por: c.repassadoPor,
      prometido_para: c.prometidoPara, ordem: i + 1
    }));
    if (cards.length) {
      await cli.query(`INSERT INTO tab_painel_aviso_card SELECT * FROM jsonb_populate_recordset(NULL::tab_painel_aviso_card, $1::jsonb)`, [JSON.stringify(cards)]);
    }
    const repasses = dados.cards.map(c => c.repasseDe).filter(Boolean);
    if (repasses.length && !teste) {
      await cli.query(`UPDATE tab_painel_aviso_promessa SET status = 'ATENDIDA', resolvida_em = NOW(), motivo = $2
        WHERE id = ANY($1::bigint[]) AND status = 'REPASSADA'`, [repasses, `AVISO_${id}`]);
    }
    return rows[0];
  });
}

// Gera os avisos do ciclo. Idempotente: gestor que já tem aviso no ciclo é pulado.
// Com processo com erro e antes da leitura das 12h, o gestor que tem card nele espera.
async function gerarAvisos(Pg, { ciclo, agora, cfg, leitura, gestorIds = null, teste = false, telefone = null }) {
  cfg = cfg || await lerConfig(Pg);
  const [{ houve }] = await Pg.connectAndQuery(
    `SELECT EXISTS (SELECT 1 FROM tab_painel_aviso WHERE NOT teste AND ciclo < @ciclo::date) AS houve`, { ciclo });
  let { fechamento, mesRef } = A.ehFechamento(ciclo, cfg);
  if (!houve && !fechamento) { fechamento = true; mesRef = A.somarDias(`${ciclo.slice(0, 7)}-01`, -1).slice(0, 7) + '-01'; }   // 1º envio fecha o mês anterior
  const tipo = fechamento ? 'FECHAMENTO' : 'SEMANAL';
  const periodos = A.periodos({ agora, fechamento, mesRef });
  const base = await carregarBase(Pg, { cfg, ciclo, agora, periodos });
  const jaTem = teste ? new Set() : new Set((await Pg.connectAndQuery(
    `SELECT gestor_id FROM tab_painel_aviso WHERE ciclo = @ciclo::date AND NOT teste`, { ciclo })).map(r => trim(r.gestor_id)));
  const Suri = require('./suri');

  const resumo = { criados: 0, esperando: 0, existentes: 0, ids: [] };
  for (const g of base.gestores) {
    const id = trim(g.record_id);
    if (gestorIds && !gestorIds.includes(id)) continue;
    if (jaTem.has(id)) { resumo.existentes++; continue; }
    const setores = (g.setores || []).map(trim);
    if (!leitura.depoisDas12 && leitura.pipesComErro.length) {
      const erro = new Set(leitura.pipesComErro.map(p => p.id));
      const temCard = base.ciclos.some(c => erro.has(trim(c.pipe_id)) && A.aberto(c)
        && A.setoresDoCard(c, base.setorPorUsuario).some(s => setores.includes(s)));
      if (temCard) { resumo.esperando++; continue; }
    }
    const [ant] = await Pg.connectAndQuery(`
      SELECT id FROM tab_painel_aviso WHERE gestor_id = @id AND NOT teste AND ciclo < @ciclo::date ORDER BY ciclo DESC LIMIT 1`, { id, ciclo });
    const anteriores = ant ? await Pg.connectAndQuery(`SELECT status, acao FROM tab_painel_aviso_promessa WHERE aviso_id = @id`, { id: ant.id }) : null;
    const dados = montarDados({ base, gestor: g, setores, periodos, tipo, mesRef, ciclo, leitura, anteriores });
    const whatsapp = teste ? Suri.normalizePhone(telefone) : Suri.normalizePhone(g.whatsapp);
    const r = await inserirAviso(Pg, { ciclo, tipo, mesRef, gestor: g, whatsapp, setores, dados, lidoEm: leitura.lidoEm, teste });
    if (r) { resumo.criados++; resumo.ids.push(Number(r.id)); } else resumo.existentes++;
  }
  return resumo;
}

// ---------- envio ----------
function mensagem(aviso, cfg, qual) {
  const d = aviso.dados || {};
  const tipo = qual === 'lembrete' ? 'lembrete' : aviso.tipo === 'FECHAMENTO' ? 'fechamento' : 'semanal';
  const mesRef = aviso.mes_ref ? A.diaDe(aviso.mes_ref) : null;
  return {
    templateId: trim(cfg.templates[tipo]),
    parameters: A.parametros(tipo, {
      nome: aviso.gestor_nome, setores: aviso.setores || [], link: linkDo(aviso.token),
      mesNome: mesRef ? A.MESES[Number(mesRef.slice(5, 7)) - 1] : '', dataAviso: A.ddmm(A.diaDe(aviso.ciclo)),
      numeros: d.total || {}
    })
  };
}

async function chamar(enviar, phone, m) {
  if (!m.templateId) return { ok: false, erro: 'template não configurado' };
  try {
    const r = await enviar({ phone, templateId: m.templateId, parameters: m.parameters });
    return r && r.ok ? { ok: true } : { ok: false, erro: trim((r && (r.erro || JSON.stringify(r.raw || ''))) || 'falha no envio').slice(0, 500) };
  } catch (e) {
    return { ok: false, erro: trim(e.message).slice(0, 500) };
  }
}

async function enviarPendentes(Pg, { ciclo = null, ids = null, enviar, cfg }) {
  cfg = cfg || await lerConfig(Pg);
  const alvo = await Pg.connectAndQuery(ids
    ? `SELECT id FROM tab_painel_aviso WHERE id = ANY(@ids::bigint[]) AND status = 'PENDENTE' ORDER BY id`
    : `SELECT id FROM tab_painel_aviso WHERE ciclo = @ciclo::date AND NOT teste AND status = 'PENDENTE' ORDER BY id`, { ciclo, ids });
  const r = { enviados: 0, erros: 0 };
  for (const { id } of alvo) {
    const [a] = await Pg.connectAndQuery(`
      UPDATE tab_painel_aviso SET status = 'ENVIANDO', tentativas = tentativas + 1
       WHERE id = @id AND status = 'PENDENTE' RETURNING *`, { id });
    if (!a) continue;   // outro processo pegou
    const res = await chamar(enviar, a.whatsapp, mensagem(a, cfg, 'aviso'));
    await Pg.connectAndQuery(`
      UPDATE tab_painel_aviso SET status = @st, enviado_em = CASE WHEN @ok THEN NOW() ELSE enviado_em END, erro = @erro WHERE id = @id`,
    { id, st: res.ok ? 'ENVIADO' : 'ERRO', ok: res.ok, erro: res.ok ? null : res.erro });
    res.ok ? r.enviados++ : r.erros++;
  }
  return r;
}

async function enviarLembretes(Pg, { ciclo, enviar, cfg }) {
  cfg = cfg || await lerConfig(Pg);
  const alvo = await Pg.connectAndQuery(`
    SELECT id FROM tab_painel_aviso
     WHERE ciclo = @ciclo::date AND NOT teste AND status = 'ENVIADO' AND ciencia_em IS NULL AND lembrete_status IS NULL
     ORDER BY id`, { ciclo });
  const r = { enviados: 0, erros: 0 };
  for (const { id } of alvo) {
    const [a] = await Pg.connectAndQuery(`
      UPDATE tab_painel_aviso SET lembrete_status = 'ENVIANDO'
       WHERE id = @id AND lembrete_status IS NULL AND ciencia_em IS NULL RETURNING *`, { id });
    if (!a) continue;
    const res = await chamar(enviar, a.whatsapp, mensagem(a, cfg, 'lembrete'));
    await Pg.connectAndQuery(`
      UPDATE tab_painel_aviso SET lembrete_status = @st, lembrete_em = NOW(), lembrete_erro = @erro WHERE id = @id`,
    { id, st: res.ok ? 'ENVIADO' : 'ERRO', erro: res.ok ? null : res.erro });
    res.ok ? r.enviados++ : r.erros++;
  }
  return r;
}

// ---------- promessas ----------
// Reavalia as promessas em aberto contra os eventos do ciclo dos cards. Gestor que
// saiu do setor: a promessa em aberto é encerrada sem contar contra ele.
async function atualizarPromessas(Pg, agora) {
  const ps = await Pg.connectAndQuery(`
    SELECT * FROM tab_painel_aviso_promessa WHERE NOT teste AND status IN ('ABERTA', 'VENCEU') AND acao <> 'REPASSAR'`, {});
  if (!ps.length) return { mudaram: 0 };
  const ids = [...new Set(ps.map(p => trim(p.card_id)))];
  const desde = new Date(Math.min(...ps.map(p => new Date(p.criado_em).getTime())));
  const [eventos, ciclos, vinculos] = await Promise.all([
    Pg.connectAndQuery(`SELECT card_id, tipo, em, para FROM tab_painel_card_evento WHERE card_id = ANY(@ids::text[]) AND em > @desde`, { ids, desde }),
    Pg.connectAndQuery(`SELECT card_id, situacao FROM tab_painel_card_ciclo WHERE card_id = ANY(@ids::text[])`, { ids }),
    Pg.connectAndQuery(`
      SELECT sg.gestor_id, s.nome FROM tab_painel_setor_gestor sg
        JOIN tab_painel_setor s ON s.id = sg.setor_id
        JOIN tab_painel_gestor g ON g.record_id = sg.gestor_id AND g.no_pipefy`, {})
  ]);
  const cicloDe = new Map(ciclos.map(c => [trim(c.card_id), c]));
  const noSetor = new Set(vinculos.map(v => `${trim(v.gestor_id)}|${trim(v.nome)}`));
  let mudaram = 0;
  for (const p of ps) {
    let r = A.avaliarPromessa({ promessa: p, eventos: eventos.filter(e => trim(e.card_id) === trim(p.card_id)), ciclo: cicloDe.get(trim(p.card_id)), agora });
    if (r.status === 'ABERTA' && p.status === 'ABERTA' && p.setor && !noSetor.has(`${trim(p.gestor_id)}|${trim(p.setor)}`)) {
      r = { status: 'CANCELADA', em: new Date(agora).toISOString(), motivo: 'GESTOR_SAIU_DO_SETOR' };
    }
    if (r.status === p.status) continue;
    await Pg.connectAndQuery(`
      UPDATE tab_painel_aviso_promessa SET status = @st, resolvida_em = @em, motivo = @motivo WHERE id = @id AND status = @antes`,
    { id: p.id, st: r.status, em: r.em, motivo: r.motivo, antes: p.status });
    mudaram++;
  }
  return { mudaram };
}

// ---------- job ----------
async function avisarTiPorEmail({ assunto, texto }) {
  const Email = require('./emailService');
  await Email.sendEmail({ to: process.env.PAINEL_AVISO_EMAIL_TI || 'ti@gnatus.com.br', subject: assunto, text: texto });
}

async function executar(app, agora = new Date(), deps = {}) {
  const { Pg } = app.services;
  const cfg = await lerConfig(Pg);
  if (!cfg.ativo) return { desligado: true };
  const enviar = deps.enviar || ((m) => require('./suri').enviarTemplateId(m));
  const avisarTi = deps.avisarTi || avisarTiPorEmail;
  const hoje = A.diaEm(agora), hora = horaEm(agora);
  const resumo = { hoje, promessas: await atualizarPromessas(Pg, agora) };
  if (!A.diaUtil(hoje, cfg.feriados) || hora < cfg.avisoHora) return resumo;

  const ciclo = A.cicloDaSemana(hoje, cfg);
  if (hoje === ciclo && ciclo >= cfg.primeiroEnvio) {
    const leitura = await leituraDoDia(Pg, hoje);
    if (leitura) {
      resumo.gerados = await gerarAvisos(Pg, { ciclo, agora, cfg, leitura });
      resumo.envio = await enviarPendentes(Pg, { ciclo, enviar, cfg });
    } else if (hora >= '19:00') {
      const [ja] = await Pg.connectAndQuery(`SELECT valor FROM tab_painel_aviso_config WHERE chave = 'alertaSemLeitura'`, {});
      if (!ja || ja.valor !== ciclo) {
        await gravarChave(Pg, 'alertaSemLeitura', ciclo);
        await avisarTi({
          assunto: `Avisos aos gestores de ${A.ddmm(ciclo)} não enviados: sem leitura do Pipefy no dia`,
          texto: `Nenhuma leitura completa do Pipefy funcionou hoje (${A.ddmm(ciclo)}), então os avisos semanais aos gestores não foram enviados.\n`
            + `Confira a leitura em Gerência > Painel à Vista > Configuração e o log do job painel-pipefy.`
        }).catch(e => console.warn('[painel-aviso] e-mail para a TI falhou:', e.message));
      }
      resumo.envio = 'SEM_LEITURA';
    } else resumo.envio = 'ESPERANDO_LEITURA';
  }
  if (hoje === A.diaDoLembrete(ciclo, cfg.feriados) && ciclo >= cfg.primeiroEnvio) {
    resumo.lembretes = await enviarLembretes(Pg, { ciclo, enviar, cfg });
  }
  return resumo;
}

module.exports = {
  lerConfig, salvarConfig, leituraDoDia, ultimaLeitura, gerarAvisos, enviarPendentes, enviarLembretes, atualizarPromessas, executar,
  linkDo, horaEm, mensagem, carregarBase
};
