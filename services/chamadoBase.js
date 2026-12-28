// services/chamadoBase.js — apoio às gravações dos chamados e do TAP: travar, registrar o
// evento com os e-mails na fila e rodar em transação. O envio vem depois e não desfaz a ação.
const Email = require('./chamadoEmail');

const erro = (status, msg) => Object.assign(new Error(msg), { status });
const limpo = (v) => (typeof v === 'string' ? v.trim() : '');
const MAX_TEXTO = 10000;

function textoObrigatorio(v, msg) {
  const t = limpo(v);
  if (!t) throw erro(400, msg);
  if (t.length > MAX_TEXTO) throw erro(400, `Texto muito longo (até ${MAX_TEXTO} caracteres).`);
  return t;
}

async function travar(client, id, ator) {
  const { rows } = await client.query(`SELECT *, prazo::text AS prazo, prazo_original::text AS prazo_original
    FROM tab_ti_chamado WHERE id = $1 FOR UPDATE`, [id]);
  const c = rows[0];
  if (!c || (!ator.atendeTI && c.solicitante_id !== ator.id)) throw erro(404, 'Chamado não encontrado.');
  return c;
}

async function usuario(client, id) {
  if (!id) return null;
  return (await client.query('SELECT id, nome, email, ativo FROM tab_intranet_usr WHERE id = $1', [id])).rows[0] || null;
}

async function alterar(client, id, campos) {
  const nomes = Object.keys(campos);
  await client.query(`UPDATE tab_ti_chamado SET ${nomes.map((n, i) => `${n} = $${i + 2}`).join(', ')}${nomes.length ? ', ' : ''}atualizado_em = NOW()
    WHERE id = $1`, [id, ...nomes.map(n => campos[n])]);
}

// Evento + anexos + e-mails. `acontecimento` null = ninguém é avisado. `avisos` = um e-mail
// para cada item, com dados próprios que não ficam no histórico (ex.: { para, papeis }).
async function registrar(client, { id, ator, tipo, interno = false, texto = null, dados = {}, arquivos = [], acontecimento = tipo, avisos = [{}] }) {
  const { rows } = await client.query(`INSERT INTO tab_ti_chamado_evento (chamado_id, tipo, autor_id, interno, texto, dados)
    VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`, [id, tipo, ator.id, interno, texto, JSON.stringify(dados)]);
  const eventoId = rows[0].id;
  for (const a of arquivos) {
    await client.query(`INSERT INTO tab_ti_chamado_anexo (chamado_id, evento_id, interno, nome, caminho, mime, tamanho, enviado_por)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`, [id, eventoId, interno, a.nome, a.caminho, a.mime, a.tamanho, ator.id]);
  }
  if (!acontecimento || interno) return eventoId;

  const c = (await client.query(`SELECT c.id, c.titulo, c.status, c.prioridade, c.prazo::text AS prazo, c.solicitante_id, c.responsavel_id, t.nome AS "tipoNome"
    FROM tab_ti_chamado c JOIN tab_ti_chamado_tipo t ON t.codigo = c.tipo WHERE c.id = $1`, [id])).rows[0];
  c.solicitante = await usuario(client, c.solicitante_id);
  c.responsavel = await usuario(client, c.responsavel_id);
  const nomes = arquivos.map(a => a.nome).join(', ');
  const corpo = [texto, nomes && `Anexos: ${nomes}`].filter(Boolean).join('\n\n');
  await Email.enfileirar(client, { chamadoId: id, eventoId,
    mensagens: avisos.flatMap(extra => Email.montar({ acontecimento, chamado: c, autor: ator, dados: { ...dados, ...extra, texto: corpo } })) });
  return eventoId;
}

async function emTransacao(Pg, fn) {
  const r = await Pg.withTransaction(fn);
  Promise.resolve().then(() => Email.processar(Pg)).catch(e => console.error('[chamados] envio de e-mail:', e.message));
  return r;
}

module.exports = { erro, limpo, textoObrigatorio, MAX_TEXTO, travar, usuario, alterar, registrar, emTransacao };
