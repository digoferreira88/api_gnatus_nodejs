// services/chamadoAcoes.js — tudo o que grava nos chamados de TI.
//
// Cada ação é uma transação: trava o chamado, confere a regra, grava a mudança, o evento
// da linha do tempo e os e-mails na fila. O envio vem depois e não desfaz a ação.
// ator = { id, nome, atendeTI }. Erros esperados saem com `status` HTTP.
const Email = require('./chamadoEmail');
const { TIPOS, CHECKLIST, validarRespostas, dataValida } = require('./chamadoTipos');
const { ABERTOS, TRABALHO, FINAIS, PRIORIDADES, podeMudar, hojeSP, prazoInicial } = require('./chamadoRegras');

const erro = (status, msg) => Object.assign(new Error(msg), { status });
const limpo = (v) => (typeof v === 'string' ? v.trim() : '');
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const MAX_TEXTO = 10000;

function textoObrigatorio(v, msg) {
  const t = limpo(v);
  if (!t) throw erro(400, msg);
  if (t.length > MAX_TEXTO) throw erro(400, `Texto muito longo (até ${MAX_TEXTO} caracteres).`);
  return t;
}

// ---------- leituras de apoio ----------
async function setorDoUsuario(Pg, userId) {
  const { rows } = await Pg.pool.query(`
    WITH porUsuario AS (SELECT depto_desc FROM tab_uni_colaborador WHERE ativo AND user_id = $1),
         porMatricula AS (
           SELECT c.depto_desc FROM tab_uni_colaborador c JOIN tab_intranet_usr u ON u.id = $1
            WHERE c.ativo AND NOT EXISTS (SELECT 1 FROM porUsuario)
              AND LTRIM(TRIM(u.matricula), '0') <> '' AND LTRIM(TRIM(c.matricula), '0') = LTRIM(TRIM(u.matricula), '0'))
    SELECT depto_desc FROM porUsuario UNION ALL SELECT depto_desc FROM porMatricula`, [userId]);
  return rows.length === 1 ? limpo(rows[0].depto_desc) || null : null;
}

async function listarSetores(Pg) {
  const { rows } = await Pg.pool.query(`SELECT DISTINCT TRIM(depto_desc) s FROM tab_uni_colaborador
    WHERE ativo AND TRIM(depto_desc) <> '' ORDER BY 1`);
  return rows.map(r => r.s);
}

async function estaLiberado(Pg) {
  const { rows } = await Pg.pool.query(`SELECT valor FROM tab_ti_chamado_config WHERE chave = 'liberado'`);
  return rows[0]?.valor === true;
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

async function tipoDoBanco(client, codigo) {
  const t = (await client.query('SELECT * FROM tab_ti_chamado_tipo WHERE codigo = $1', [String(codigo || '')])).rows[0];
  if (!t || !t.ativo || !Object.hasOwn(TIPOS, t.codigo)) throw erro(400, 'Tipo de chamado inválido.');
  return t;
}

// ---------- gravações de apoio ----------
async function alterar(client, id, campos) {
  const nomes = Object.keys(campos);
  await client.query(`UPDATE tab_ti_chamado SET ${nomes.map((n, i) => `${n} = $${i + 2}`).join(', ')}${nomes.length ? ', ' : ''}atualizado_em = NOW()
    WHERE id = $1`, [id, ...nomes.map(n => campos[n])]);
}

async function criarChecklist(client, id, tipo) {
  if (!TIPOS[tipo].checklist) return;
  await client.query(`INSERT INTO tab_ti_chamado_check (chamado_id, item) SELECT $1, UNNEST($2::text[]) ON CONFLICT DO NOTHING`, [id, CHECKLIST]);
}

// Evento + anexos + e-mails. `acontecimento` null = ninguém é avisado.
async function registrar(client, { id, ator, tipo, interno = false, texto = null, dados = {}, arquivos = [], acontecimento = tipo }) {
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
    mensagens: Email.montar({ acontecimento, chamado: c, autor: ator, dados: { ...dados, texto: corpo } }) });
  return eventoId;
}

async function emTransacao(Pg, fn) {
  const r = await Pg.withTransaction(fn);
  Promise.resolve().then(() => Email.processar(Pg)).catch(e => console.error('[chamados] envio de e-mail:', e.message));
  return r;
}

// ---------- abertura ----------
async function abrir(Pg, p) {
  const { ator, arquivos = [] } = p;
  if (!UUID.test(String(p.envioId || ''))) throw erro(400, 'Envio inválido. Recarregue a página.');
  const titulo = limpo(p.titulo).replace(/\s+/g, ' ');
  if (!titulo || titulo.length > 150) throw erro(400, 'Informe um título de até 150 caracteres.');
  const descricao = textoObrigatorio(p.descricao, 'Descreva a solicitação.');
  const solicitanteId = p.solicitanteId ? Number(p.solicitanteId) : ator.id;
  if (solicitanteId !== ator.id && !ator.atendeTI) throw erro(403, 'Só a TI abre chamado em nome de outra pessoa.');
  if (!ator.atendeTI && !(await estaLiberado(Pg))) throw erro(403, 'A abertura de chamados ainda não foi liberada.');
  if (!Number.isInteger(solicitanteId) || !(await usuario(Pg.pool, solicitanteId))?.ativo) throw erro(400, 'Solicitante inválido.');

  const tipo = await tipoDoBanco(Pg.pool, p.tipo);
  const respostas = validarRespostas(tipo.codigo, p.respostas);
  let setor = await setorDoUsuario(Pg, solicitanteId);
  if (!setor) {
    setor = limpo(p.setor);
    if (!(await listarSetores(Pg)).includes(setor)) throw erro(400, 'Escolha o setor.');
  }
  const prazo = prazoInicial({ dias: tipo.dias_prazo, tipo: tipo.codigo, respostas, hoje: hojeSP() });

  return emTransacao(Pg, async (client) => {
    const { rows } = await client.query(`
      INSERT INTO tab_ti_chamado (envio_id, tipo, titulo, descricao, respostas, bloqueia, prioridade, solicitante_id, aberto_por, setor, prazo, prazo_original)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$11) ON CONFLICT (envio_id) DO NOTHING RETURNING id`,
    [p.envioId, tipo.codigo, titulo, descricao, JSON.stringify(respostas), p.bloqueia === true, p.bloqueia === true ? 'ALTA' : 'MEDIA',
      solicitanteId, ator.id, setor, prazo]);
    if (!rows.length) {
      const ja = (await client.query('SELECT id FROM tab_ti_chamado WHERE envio_id = $1 AND aberto_por = $2', [p.envioId, ator.id])).rows[0];
      if (!ja) throw erro(409, 'Envio repetido. Recarregue a página.');
      return { id: ja.id, repetido: true };
    }
    const id = rows[0].id;
    await criarChecklist(client, id, tipo.codigo);
    await registrar(client, { id, ator, tipo: 'ABERTO', texto: descricao, arquivos });
    return { id, repetido: false };
  });
}

// ---------- conversa ----------
async function responder(Pg, { ator, id, texto, interno = false, aguardar = false, arquivos = [] }) {
  const msg = limpo(texto) || !arquivos.length ? textoObrigatorio(texto, 'Escreva a mensagem.') : null;
  return emTransacao(Pg, async (client) => {
    const c = await travar(client, id, ator);
    if (interno && !ator.atendeTI) throw erro(403, 'Só a TI registra nota interna.');
    if (FINAIS.includes(c.status)) throw erro(409, 'Este chamado já foi finalizado e não aceita mensagens.');
    if (interno) return { eventoId: await registrar(client, { id, ator, tipo: 'NOTA_INTERNA', interno: true, texto: msg, arquivos }) };

    const doUsuario = c.solicitante_id === ator.id && c.responsavel_id !== ator.id;
    const campos = {};
    const dados = {};
    if (doUsuario && c.status === 'AGUARDANDO_USUARIO') campos.status = 'EM_ATENDIMENTO';
    if (!doUsuario && aguardar && podeMudar(c.status, 'AGUARDANDO_USUARIO', 'TI') && c.status !== 'RESOLVIDO') {
      campos.status = 'AGUARDANDO_USUARIO';
      if (!c.responsavel_id) Object.assign(campos, { responsavel_id: ator.id, assumido_em: new Date() });
    }
    if (campos.status) dados.mudancas = { status: { de: c.status, para: campos.status } };
    await alterar(client, id, campos);
    return { eventoId: await registrar(client, { id, ator, tipo: 'RESPOSTA', texto: msg, dados, arquivos,
      acontecimento: doUsuario ? 'RESPOSTA_USUARIO' : 'RESPOSTA_TI' }) };
  });
}

// ---------- ações ----------
function exigirMudanca(c, para, ator) {
  if (!podeMudar(c.status, para, ator.atendeTI ? 'TI' : 'SOLICITANTE')) throw erro(409, 'O chamado mudou de situação. Atualize a página.');
}
const comResponsavel = (c, ator) => (c.responsavel_id ? {} : { responsavel_id: ator.id, assumido_em: c.assumido_em || new Date() });

const ACOES = {
  assumir: { ti: true, async rodar(client, { c, ator }) {
    if (c.responsavel_id) throw erro(409, `Este chamado já foi assumido por ${(await usuario(client, c.responsavel_id)).nome}.`);
    exigirMudanca(c, 'EM_ATENDIMENTO', ator);
    await alterar(client, c.id, { status: 'EM_ATENDIMENTO', ...comResponsavel(c, ator) });
    await registrar(client, { id: c.id, ator, tipo: 'ASSUMIDO' });
  } },

  atualizar: { ti: true, async rodar(client, { c, ator, dados: d }) {
    if (!ABERTOS.includes(c.status)) throw erro(409, 'Chamado resolvido ou finalizado. Reabra para alterar.');
    const campos = {};
    const mudancas = {};

    if (d.responsavelId !== undefined && Number(d.responsavelId) !== c.responsavel_id) {
      const novo = (await client.query(`SELECT u.id, u.nome FROM tab_intranet_usr u WHERE u.id = $1 AND u.ativo
        AND EXISTS (SELECT 1 FROM tab_intranet_usr_permissoes p WHERE p.id_user = u.id AND p.id_permissao IN (0, 1036))`,
      [Number(d.responsavelId) || 0])).rows[0];
      if (!novo) throw erro(400, 'Essa pessoa não atende chamados.');
      mudancas.responsavel = { de: (await usuario(client, c.responsavel_id))?.nome || null, para: novo.nome };
      Object.assign(campos, { responsavel_id: novo.id, assumido_em: c.assumido_em || new Date() });
    }
    let status = c.status;
    if (d.status !== undefined && d.status !== c.status) {
      if (!TRABALHO.includes(d.status)) throw erro(400, 'Status inválido.');
      status = d.status;
    } else if (c.status === 'NOVO' && campos.responsavel_id) status = 'EM_ATENDIMENTO';
    if (status !== c.status) {
      mudancas.status = { de: c.status, para: status };
      campos.status = status;
      if (!campos.responsavel_id) Object.assign(campos, comResponsavel(c, ator));
    }
    if (d.prioridade !== undefined && d.prioridade !== c.prioridade) {
      if (!PRIORIDADES.includes(d.prioridade)) throw erro(400, 'Prioridade inválida.');
      campos.prioridade = d.prioridade;
      mudancas.prioridade = { de: c.prioridade, para: d.prioridade };
    }
    let motivo;
    if (d.prazo !== undefined && (d.prazo || null) !== c.prazo) {
      const prazo = d.prazo || null;
      if (prazo && !dataValida(prazo)) throw erro(400, 'Prazo inválido.');
      if (c.prazo) motivo = textoObrigatorio(d.motivo, 'Informe o motivo da mudança de prazo.');
      campos.prazo = prazo;
      if (!c.prazo_original) campos.prazo_original = prazo;
      mudancas.prazo = { de: c.prazo, para: prazo };
    }
    if (d.tipo !== undefined && d.tipo !== c.tipo) {
      const novo = await tipoDoBanco(client, d.tipo);
      const antigo = (await client.query('SELECT nome FROM tab_ti_chamado_tipo WHERE codigo = $1', [c.tipo])).rows[0];
      campos.tipo = novo.codigo;
      mudancas.tipo = { de: antigo.nome, para: novo.nome };
      await criarChecklist(client, c.id, novo.codigo);
    }
    const avisa = Object.keys(mudancas).length > 0;
    if (d.scNumero !== undefined && (limpo(d.scNumero) || null) !== c.sc_numero) {
      const sc = limpo(d.scNumero) || null;
      if (sc && sc.length > 20) throw erro(400, 'Número da SC: até 20 caracteres.');
      campos.sc_numero = sc;
    }
    if (!Object.keys(campos).length) throw erro(400, 'Nada foi alterado.');
    await alterar(client, c.id, campos);
    const dados = { mudancas, ...(motivo && { motivo }), ...('sc_numero' in campos && { sc: { de: c.sc_numero, para: campos.sc_numero } }) };
    await registrar(client, { id: c.id, ator, tipo: 'ATUALIZADO', dados, acontecimento: avisa ? 'ATUALIZADO' : null });
  } },

  resolver: { ti: true, async rodar(client, { c, ator, dados }) {
    exigirMudanca(c, 'RESOLVIDO', ator);
    const solucao = textoObrigatorio(dados.solucao, 'Descreva a solução.');
    await alterar(client, c.id, { status: 'RESOLVIDO', solucao, resolvido_em: new Date(), ...comResponsavel(c, ator) });
    await registrar(client, { id: c.id, ator, tipo: 'RESOLVIDO', texto: solucao });
  } },

  confirmar: { async rodar(client, { c, ator, dados }) {
    if (c.solicitante_id !== ator.id) throw erro(403, 'Só quem abriu o chamado confirma a solução.');
    exigirMudanca(c, 'ENCERRADO', ator);
    const nota = Number(dados.nota);
    if (!Number.isInteger(nota) || nota < 1 || nota > 5) throw erro(400, 'Dê uma nota de 1 a 5.');
    const obs = limpo(dados.notaObs).slice(0, 2000) || null;
    await alterar(client, c.id, { status: 'ENCERRADO', nota, nota_obs: obs, encerrado_em: new Date() });
    await registrar(client, { id: c.id, ator, tipo: 'ENCERRADO', texto: `Avaliação: ${nota} de 5.${obs ? `\n${obs}` : ''}` });
  } },

  encerrar: { ti: true, async rodar(client, { c, ator }) {
    exigirMudanca(c, 'ENCERRADO', ator);
    await alterar(client, c.id, { status: 'ENCERRADO', encerrado_em: new Date() });
    await registrar(client, { id: c.id, ator, tipo: 'ENCERRADO' });
  } },

  reabrir: { async rodar(client, { c, ator, dados }) {
    if (!['RESOLVIDO', 'ENCERRADO'].includes(c.status)) throw erro(409, 'Este chamado não pode ser reaberto.');
    exigirMudanca(c, 'EM_ATENDIMENTO', ator);
    const motivo = textoObrigatorio(dados.motivo, 'Informe o motivo da reabertura.');
    await alterar(client, c.id, { status: 'EM_ATENDIMENTO', solucao: null, nota: null, nota_obs: null, resolvido_em: null, encerrado_em: null });
    await registrar(client, { id: c.id, ator, tipo: 'REABERTO', dados: { motivo } });
  } },

  cancelar: { async rodar(client, { c, ator, dados }) {
    exigirMudanca(c, 'CANCELADO', ator);
    const donoEmNovo = c.solicitante_id === ator.id && c.status === 'NOVO';
    const motivo = donoEmNovo ? limpo(dados.motivo).slice(0, MAX_TEXTO) : textoObrigatorio(dados.motivo, 'Informe o motivo do cancelamento.');
    await alterar(client, c.id, { status: 'CANCELADO', encerrado_em: new Date() });
    await registrar(client, { id: c.id, ator, tipo: 'CANCELADO', dados: motivo ? { motivo } : {} });
  } }
};

async function executar(Pg, { ator, id, acao, dados }) {
  if (!Object.hasOwn(ACOES, acao)) throw erro(400, 'Ação inválida.');
  return emTransacao(Pg, async (client) => {
    const c = await travar(client, id, ator);
    if (ACOES[acao].ti && !ator.atendeTI) throw erro(403, 'Ação exclusiva da TI.');
    await ACOES[acao].rodar(client, { c, ator, dados: dados || {} });
    return (await client.query('SELECT status FROM tab_ti_chamado WHERE id = $1', [id])).rows[0];
  });
}

async function marcarCheck(Pg, { ator, id, item, feito }) {
  if (!ator.atendeTI) throw erro(403, 'Ação exclusiva da TI.');
  const r = await Pg.pool.query(`UPDATE tab_ti_chamado_check SET feito = $3, feito_por = CASE WHEN $3 THEN $4::int END,
    feito_em = CASE WHEN $3 THEN NOW() END WHERE chamado_id = $1 AND item = $2`, [id, String(item), feito === true, ator.id]);
  if (!r.rowCount) throw erro(404, 'Item não encontrado.');
}

module.exports = { abrir, responder, executar, marcarCheck, setorDoUsuario, listarSetores, estaLiberado, ACOES: Object.keys(ACOES) };
