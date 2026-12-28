// services/chamadoEmail.js — e-mails dos chamados de TI: quem recebe, texto e fila.
//
// A ação grava os e-mails na própria transação (enfileirar) e o envio vem depois
// (processar), logo em seguida e pelo job "chamados-email". Falha de envio nunca desfaz a
// ação: tenta de novo até 5 vezes e então fica como FALHA, visível para a TI no chamado.
const { sendEmail, SENDER } = require('./emailService');
const { ROTULO_STATUS, ROTULO_PRIORIDADE } = require('./chamadoRegras');
const { PAPEIS } = require('./tapModelo');

const BASE = String(process.env.INTRANET_URL || 'https://intranew.gnatus.com.br').replace(/\/+$/, '');
const MAX_TENTATIVAS = 5;
const ESPERA_MIN = [1, 5, 15, 60];
const LOTE = 20;

const esc = (v) => String(v == null ? '' : v).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const linhas = (v) => esc(v).replace(/\r?\n/g, '<br>');
const dataBR = (d) => (d ? d.split('-').reverse().join('/') : 'sem prazo');

const FORMATO = {
  status: ['Status', v => ROTULO_STATUS[v]],
  responsavel: ['Responsável', v => v || 'ninguém'],
  solicitante: ['Solicitante', v => v],
  prioridade: ['Prioridade', v => ROTULO_PRIORIDADE[v]],
  prazo: ['Prazo', dataBR],
  tipo: ['Tipo', v => v]
};

const papeis = (l) => l.map(p => PAPEIS[p]).join(' e ');
// solicitante / ti: recebe? ('RESP' = responsável ativo ou, sem ele, a caixa da TI).
// dados.para substitui os dois. Os TAP_* levam ao termo, e não ao chamado: quem só assina
// não vê a conversa.
const ACONTECIMENTOS = {
  ABERTO: { frase: () => 'O chamado foi aberto.', ti: () => 'CAIXA' },
  ASSUMIDO: { frase: ({ autor }) => `${autor.nome} assumiu o chamado.` },
  ATUALIZADO: {
    frase: ({ autor }) => `${autor.nome} atualizou o chamado.`,
    ti: ({ chamado, autor, dados }) => (dados.mudancas?.responsavel && chamado.responsavel?.id !== autor.id ? 'RESP' : null)
  },
  RESPOSTA_TI: { frase: ({ autor }) => `${autor.nome} respondeu:` },
  RESPOSTA_USUARIO: { frase: ({ autor }) => `${autor.nome} respondeu:`, solicitante: false, ti: () => 'RESP' },
  RESOLVIDO: { frase: ({ autor }) => `${autor.nome} resolveu o chamado. Solução:`, botoes: ['Confirmar solução', 'Reabrir'] },
  REABERTO: { frase: ({ autor }) => `${autor.nome} reabriu o chamado.`, ti: () => 'RESP' },
  ENCERRADO: { frase: ({ autor }) => `${autor.nome} encerrou o chamado.`, ti: ({ chamado, autor }) => (autor.id === chamado.solicitante.id ? 'RESP' : null) },
  CANCELADO: { frase: ({ autor }) => `${autor.nome} cancelou o chamado.`, ti: ({ chamado, autor }) => (autor.id === chamado.solicitante.id ? 'RESP' : null) },
  TAP_ENVIADO: { frase: ({ autor }) => `${autor.nome} enviou o termo de abertura do projeto para a análise da TI.`, solicitante: false, ti: () => 'RESP' },
  TAP_DEVOLVIDO: { frase: ({ autor }) => `${autor.nome} analisou o termo e devolveu com sugestões:` },
  TAP_EM_ASSINATURA: { frase: ({ dados }) => `O termo de abertura do projeto está pronto para a sua assinatura. Você assina como: ${papeis(dados.papeis)}.` },
  TAP_ASSINADO: { frase: ({ autor, dados }) => `${autor.nome} assinou o termo como ${PAPEIS[dados.papel]}.`, ti: () => 'RESP' },
  TAP_APROVADO: { frase: () => 'Todos assinaram: o projeto está aprovado.', ti: () => 'RESP' },
  TAP_REPROVADO: { frase: ({ autor, dados }) => `${autor.nome} reprovou o termo, como ${PAPEIS[dados.papel]}. A TI vai analisar de novo.`, ti: () => 'RESP' },
  TAP_RETIRADO: { frase: () => 'A TI retirou o termo da assinatura. Você recebe outro aviso quando ele voltar.' },
  TAP_NOVA_VERSAO: { frase: ({ autor, dados }) => `${autor.nome} abriu a versão ${dados.tap.versao} do termo.` }
};

function destinatarios(def, ctx) {
  if (ctx.dados.para) return [ctx.dados.para.trim().toLowerCase()];
  const { solicitante, responsavel } = ctx.chamado;
  const lista = [];
  if (def.solicitante !== false && solicitante.ativo) lista.push(solicitante.email);
  const ti = def.ti && def.ti(ctx);
  if (ti) lista.push(ti === 'RESP' && responsavel?.ativo ? responsavel.email : SENDER);
  return [...new Set(lista.map(e => e.trim().toLowerCase()))];
}

function montar({ acontecimento, chamado, autor, dados = {} }) {
  const def = ACONTECIMENTOS[acontecimento];
  const ctx = { chamado, autor, dados };
  const { tap } = dados;
  const link = `${BASE}/chamados/${chamado.id}${tap ? '/tap' : ''}`;
  const nome = tap ? tap.codigo : `Chamado #${chamado.id}`;
  const frase = def.frase(ctx);
  const mudancas = Object.entries(dados.mudancas || {}).map(([campo, m]) => {
    const [rotulo, f] = FORMATO[campo];
    return [rotulo, f(m.de), f(m.para)];
  });
  const ficha = tap ? [['Projeto', chamado.titulo], ['Versão', tap.versao], ['Solicitante', chamado.solicitante.nome]] : [['Tipo', chamado.tipoNome], ['Status', ROTULO_STATUS[chamado.status]], ['Prazo', dataBR(chamado.prazo)],
    ['Responsável', chamado.responsavel ? chamado.responsavel.nome : 'ainda sem responsável']];
  const abrir = tap ? 'Abrir o termo' : 'Abrir chamado';
  const aviso = `${tap ? 'Leia e assine' : 'Responda'} pela intranet, no botão acima. Respostas a este e-mail não entram no ${tap ? 'termo' : 'chamado'}.`;
  const assunto = `[${nome}] ${String(chamado.titulo).replace(/\s+/g, ' ').trim()}`;

  const texto = [`${nome}: ${chamado.titulo}`, '', frase, dados.texto || '',
    ...mudancas.map(([r, de, p]) => `${r}: ${de} -> ${p}`), dados.motivo ? `Motivo: ${dados.motivo}` : '', '',
    ...ficha.map(([r, v]) => `${r}: ${v}`), '', `${tap ? 'Abrir o termo' : 'Abrir o chamado'}: ${link}`, aviso.replace(', no botão acima', '')].join('\n');

  const botao = (rotulo, cheio) => `<a href="${esc(link)}" style="display:inline-block;margin:0 8px 8px 0;padding:10px 18px;border-radius:8px;`
    + `font-weight:600;text-decoration:none;border:1px solid #1e5fb5;${cheio ? 'background:#1e5fb5;color:#fff' : 'background:#fff;color:#1e5fb5'}">${rotulo}</a>`;
  const html = '<div style="font-family:Segoe UI,Arial,sans-serif;color:#1a2740;max-width:600px;font-size:15px;line-height:1.55">'
    + `<p style="margin:0;color:#5b6b82;font-size:13px">${nome}</p>`
    + `<h2 style="margin:0 0 14px;font-size:19px;color:#1e5fb5">${esc(chamado.titulo)}</h2>`
    + `<p style="margin:0 0 10px">${esc(frase)}</p>`
    + (dados.texto ? `<div style="margin:0 0 14px;padding:12px 14px;background:#f3f6fb;border-radius:8px">${linhas(dados.texto)}</div>` : '')
    + mudancas.map(([r, de, p]) => `<p style="margin:0 0 4px">${r}: ${esc(de)} &rarr; <strong>${esc(p)}</strong></p>`).join('')
    + (dados.motivo ? `<p style="margin:8px 0">Motivo: ${linhas(dados.motivo)}</p>` : '')
    + `<table style="margin:14px 0;font-size:14px;border-collapse:collapse">${ficha.map(([r, v]) =>
      `<tr><td style="padding:2px 14px 2px 0;color:#5b6b82">${r}</td><td>${esc(v)}</td></tr>`).join('')}</table>`
    + `<p style="margin:0 0 6px">${def.botoes ? def.botoes.map((b, i) => botao(b, i === 0)).join('') : botao(abrir, true)}</p>`
    + `<p style="margin:0;color:#5b6b82;font-size:13px">${aviso}</p></div>`;

  return destinatarios(def, ctx).map(para => ({ para, assunto: assunto.slice(0, 255), html, texto }));
}

async function enfileirar(client, { chamadoId, eventoId, mensagens }) {
  const ids = [];
  for (const m of mensagens) {
    const r = await client.query(`INSERT INTO tab_ti_chamado_email (chamado_id, evento_id, para, assunto, html, texto)
      VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`, [chamadoId, eventoId, m.para, m.assunto, m.html, m.texto]);
    ids.push(r.rows[0].id);
  }
  return ids;
}

// Reserva um lote e envia. proxima_em vira o limite da reserva: se o processo cair no meio,
// o e-mail volta para a fila 10 minutos depois.
async function processar(Pg, enviar = sendEmail, agora = new Date()) {
  const { rows } = await Pg.pool.query(`
    UPDATE tab_ti_chamado_email SET status = 'ENVIANDO', proxima_em = $1::timestamptz + INTERVAL '10 min'
     WHERE id IN (SELECT id FROM tab_ti_chamado_email WHERE status IN ('PENDENTE','ENVIANDO') AND proxima_em <= $1
                   ORDER BY id LIMIT ${LOTE} FOR UPDATE SKIP LOCKED)
    RETURNING id, para, assunto, html, texto, tentativas`, [agora]);
  const r = { enviados: 0, falhas: 0 };
  for (const e of rows.sort((a, b) => a.id - b.id)) {
    try {
      await enviar({ to: e.para, subject: e.assunto, html: e.html, text: e.texto });
    } catch (err) {
      const n = e.tentativas + 1;
      const fim = n >= MAX_TENTATIVAS;
      await Pg.pool.query(`UPDATE tab_ti_chamado_email SET status = $2, tentativas = $3, erro = $4,
        proxima_em = $5::timestamptz + make_interval(mins => $6) WHERE id = $1`,
      [e.id, fim ? 'FALHA' : 'PENDENTE', n, String(err.message).slice(0, 500), agora, fim ? 0 : ESPERA_MIN[n - 1]]);
      r.falhas++;
      continue;
    }
    await Pg.pool.query(`UPDATE tab_ti_chamado_email SET status = 'ENVIADO', tentativas = tentativas + 1, erro = NULL, enviado_em = NOW() WHERE id = $1`, [e.id]);
    r.enviados++;
  }
  return r;
}

module.exports = { BASE, montar, enfileirar, processar };
