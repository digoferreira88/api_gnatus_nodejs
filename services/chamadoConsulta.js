// services/chamadoConsulta.js — leituras dos chamados de TI (e a configuração dos tipos).
//
// Quem não é dono nem TI recebe 404, igual a chamado inexistente. Nota interna, anexo
// interno, checklist e falha de e-mail só saem para a TI.
const { TIPOS, dataValida } = require('./chamadoTipos');
const { STATUS, ABERTOS, COMPRA, FINAIS, PRIORIDADES, podeMudar, hojeSP, estaAtrasado } = require('./chamadoRegras');
const Tap = require('./tapConsulta');

const erro = (status, msg) => Object.assign(new Error(msg), { status });
const naoAchou = () => erro(404, 'Chamado não encontrado.');
const LIMITE_FILA = 300;
const SP = `AT TIME ZONE 'America/Sao_Paulo'`;

const CAMPOS_LISTA = `c.id, c.titulo, c.tipo, t.nome AS "tipoNome", c.status, c.prioridade, c.setor, c.prazo::text AS prazo,
  c.criado_em AS "criadoEm", c.atualizado_em AS "atualizadoEm", s.nome AS solicitante,
  (SELECT v.status FROM tab_ti_tap k JOIN tab_ti_tap_versao v ON v.tap_id = k.id WHERE k.chamado_id = c.id AND c.tipo = 'PROJETO' ORDER BY v.numero DESC LIMIT 1) AS "tapStatus", c.responsavel_id AS "responsavelId", r.nome AS responsavel`;
const DE_LISTA = `FROM tab_ti_chamado c JOIN tab_ti_chamado_tipo t ON t.codigo = c.tipo
  JOIN tab_intranet_usr s ON s.id = c.solicitante_id LEFT JOIN tab_intranet_usr r ON r.id = c.responsavel_id`;
const comAtraso = (rows, hoje) => rows.map(c => ({ ...c, atrasado: estaAtrasado(c, hoje) }));

async function contadores(Pg, { id, atendeTI }) {
  const assinaturas = await Tap.contarPendentes(Pg, id);
  const { rows } = await Pg.pool.query(`SELECT
    COUNT(*) FILTER (WHERE solicitante_id = $1 AND status IN ('AGUARDANDO_USUARIO','RESOLVIDO'))::int AS meus,
    COUNT(*) FILTER (WHERE status = 'NOVO')::int AS novos FROM tab_ti_chamado`, [id]);
  return { meus: rows[0].meus, novos: atendeTI ? rows[0].novos : 0, assinaturas };
}

async function meus(Pg, userId, situacao) {
  const { rows } = await Pg.pool.query(`SELECT ${CAMPOS_LISTA} ${DE_LISTA}
    WHERE c.solicitante_id = $1 AND (c.status = ANY($2)) = $3 ORDER BY c.atualizado_em DESC LIMIT 500`,
  [userId, FINAIS, situacao === 'finalizados']);
  return comAtraso(rows, hojeSP());
}

const CARTOES = {
  novos: ['NOVO'], atendimento: ['EM_ATENDIMENTO'], aguardando: ['AGUARDANDO_USUARIO'], compra: COMPRA,
  resolvidos: ['RESOLVIDO'], atrasados: ABERTOS, finalizados: FINAIS
};

async function fila(Pg, { ator, filtros: f }) {
  const hoje = hojeSP();
  const p = [];
  const v = (x) => { p.push(x); return `$${p.length}`; };
  const onde = [];
  const busca = String(f.busca || '').trim().slice(0, 100);

  if (f.cartao) {
    if (!Object.hasOwn(CARTOES, f.cartao)) throw erro(400, 'Filtro inválido.');
    onde.push(`c.status = ANY(${v(CARTOES[f.cartao])})`);
    if (f.cartao === 'atrasados') onde.push(`c.prazo < ${v(hoje)}::date`);
  } else if (!busca) onde.push(`c.status <> ALL(${v(FINAIS)})`);
  if (busca) {
    const like = v(`%${busca.replace(/[\\%_]/g, '\\$&')}%`);
    const num = /^#?(\d{1,9})$/.exec(busca);
    onde.push(`(c.titulo ILIKE ${like} OR s.nome ILIKE ${like}${num ? ` OR c.id = ${v(Number(num[1]))}` : ''})`);
  }
  if (f.tipo) onde.push(`c.tipo = ${v(String(f.tipo))}`);
  if (f.setor) onde.push(`c.setor = ${v(String(f.setor))}`);
  if (f.prioridade) {
    if (!PRIORIDADES.includes(f.prioridade)) throw erro(400, 'Filtro inválido.');
    onde.push(`c.prioridade = ${v(f.prioridade)}`);
  }
  if (f.responsavel === 'ninguem') onde.push('c.responsavel_id IS NULL AND c.status = \'NOVO\'');
  else if (f.responsavel) {
    const quem = f.responsavel === 'eu' ? ator.id : Number(f.responsavel);
    if (!Number.isInteger(quem)) throw erro(400, 'Filtro inválido.');
    onde.push(`c.responsavel_id = ${v(quem)}`);
  }
  for (const [campo, op] of [['de', '>='], ['ate', '<=']]) if (f[campo]) {
    if (!dataValida(String(f[campo]))) throw erro(400, 'Data inválida.');
    onde.push(`(c.criado_em ${SP})::date ${op} ${v(f[campo])}::date`);
  }

  const cartoes = (await Pg.pool.query(`SELECT
      COUNT(*) FILTER (WHERE status = 'NOVO')::int AS novos,
      COUNT(*) FILTER (WHERE status = 'EM_ATENDIMENTO')::int AS atendimento,
      COUNT(*) FILTER (WHERE status = 'AGUARDANDO_USUARIO')::int AS aguardando,
      COUNT(*) FILTER (WHERE status = ANY($1))::int AS compra,
      COUNT(*) FILTER (WHERE status = 'RESOLVIDO')::int AS resolvidos,
      COUNT(*) FILTER (WHERE status = ANY($2) AND prazo < $3::date)::int AS atrasados
    FROM tab_ti_chamado`, [COMPRA, ABERTOS, hoje])).rows[0];
  const { rows } = await Pg.pool.query(`SELECT ${CAMPOS_LISTA}, COUNT(*) OVER()::int AS total ${DE_LISTA}
    ${onde.length ? `WHERE ${onde.join(' AND ')}` : ''}
    ORDER BY (c.prazo < ${v(hoje)}::date AND c.status = ANY(${v(ABERTOS)})) IS TRUE DESC,
      ARRAY_POSITION(ARRAY['URGENTE','ALTA','MEDIA','BAIXA'], c.prioridade::text), c.prazo NULLS LAST, c.id
    LIMIT ${LIMITE_FILA}`, p);
  const total = rows.length ? rows[0].total : 0;
  return { cartoes, total, itens: comAtraso(rows.map(({ total: _t, ...c }) => c), hoje) };
}

const ROTULOS = {};
for (const t of Object.values(TIPOS)) for (const c of t.campos) ROTULOS[c.id] = ROTULOS[c.id] || c;
// Pelas perguntas de todos os tipos: as respostas sobrevivem à mudança de tipo.
const lerRespostas = (r) => Object.values(ROTULOS).filter(c => r[c.id] != null).map(c => ({ rotulo: c.rotulo,
  valor: Array.isArray(r[c.id]) ? r[c.id].join(', ') : c.tipo === 'data' ? r[c.id].split('-').reverse().join('/') : String(r[c.id]) }));

function acoesPossiveis(c, ator) {
  const quem = ator.atendeTI ? 'TI' : 'SOLICITANTE';
  const ti = ator.atendeTI;
  const dono = c.solicitanteId === ator.id;
  const lista = [
    [!FINAIS.includes(c.status), 'responder'],
    [ti && !c.responsavelId && c.status === 'NOVO', 'assumir'],
    [ti && ABERTOS.includes(c.status), 'atualizar'],
    [ti && ABERTOS.includes(c.status) && !c.solicitanteAtivo, 'trocar-solicitante'],
    [ti && podeMudar(c.status, 'RESOLVIDO', quem), 'resolver'],
    [dono && c.status === 'RESOLVIDO', 'confirmar'],
    [ti && c.status === 'RESOLVIDO', 'encerrar'],
    [['RESOLVIDO', 'ENCERRADO'].includes(c.status) && podeMudar(c.status, 'EM_ATENDIMENTO', quem), 'reabrir'],
    [podeMudar(c.status, 'CANCELADO', quem), 'cancelar']
  ];
  return lista.filter(([sim]) => sim).map(([, a]) => a);
}

async function detalhe(Pg, { ator, id }) {
  const c = (await Pg.pool.query(`SELECT ${CAMPOS_LISTA}, c.descricao, c.respostas, c.bloqueia, c.solicitante_id AS "solicitanteId",
      (SELECT ativo FROM tab_intranet_usr WHERE id = c.solicitante_id) AS "solicitanteAtivo",
      c.sc_numero AS "scNumero", c.solucao, c.nota, c.nota_obs AS "notaObs", c.prazo_original::text AS "prazoOriginal",
      c.resolvido_em AS "resolvidoEm", c.encerrado_em AS "encerradoEm", ab.nome AS "abertoPor", c.aberto_por = c.solicitante_id AS "abertoPeloDono"
    ${DE_LISTA} JOIN tab_intranet_usr ab ON ab.id = c.aberto_por WHERE c.id = $1`, [id])).rows[0];
  if (!c || (!ator.atendeTI && c.solicitanteId !== ator.id)) throw naoAchou();

  const eventos = (await Pg.pool.query(`SELECT e.id, e.tipo, e.interno, e.texto, e.dados, e.criado_em AS "criadoEm", u.nome AS autor, e.autor_id = $3 AS "doSolicitante"
    FROM tab_ti_chamado_evento e JOIN tab_intranet_usr u ON u.id = e.autor_id
    WHERE e.chamado_id = $1 AND (NOT e.interno OR $2) ORDER BY e.id`, [id, ator.atendeTI, c.solicitanteId])).rows;
  const anexos = (await Pg.pool.query(`SELECT id, evento_id, nome, mime, tamanho FROM tab_ti_chamado_anexo
    WHERE chamado_id = $1 AND (NOT interno OR $2) ORDER BY id`, [id, ator.atendeTI])).rows;
  for (const e of eventos) e.anexos = anexos.filter(a => a.evento_id === e.id).map(({ evento_id: _e, ...a }) => a);

  const r = { ...comAtraso([c], hojeSP())[0], respostas: lerRespostas(c.respostas), eventos, pode: acoesPossiveis(c, ator), tap: await Tap.resumo(Pg, id) };
  if (ator.atendeTI) {
    r.checklist = (await Pg.pool.query(`SELECT k.item, k.feito, u.nome AS "feitoPor", k.feito_em AS "feitoEm" FROM tab_ti_chamado_check k
      LEFT JOIN tab_intranet_usr u ON u.id = k.feito_por WHERE k.chamado_id = $1 ORDER BY k.item`, [id])).rows;
    r.emailsFalhos = (await Pg.pool.query(`SELECT para, erro, criado_em AS "criadoEm" FROM tab_ti_chamado_email
      WHERE chamado_id = $1 AND status = 'FALHA' ORDER BY id`, [id])).rows;
  }
  return r;
}

async function anexo(Pg, { ator, id }) {
  const a = (await Pg.pool.query(`SELECT a.nome, a.caminho, a.mime, a.interno, c.solicitante_id FROM tab_ti_chamado_anexo a
    JOIN tab_ti_chamado c ON c.id = a.chamado_id WHERE a.id = $1`, [id])).rows[0];
  if (!a || (!ator.atendeTI && (a.interno || a.solicitante_id !== ator.id))) throw erro(404, 'Anexo não encontrado.');
  return { nome: a.nome, caminho: a.caminho, mime: a.mime };
}

async function usuarios(Pg) {
  const { rows } = await Pg.pool.query(`SELECT u.id, u.nome,
      EXISTS (SELECT 1 FROM tab_intranet_usr_permissoes p WHERE p.id_user = u.id AND p.id_permissao IN (0, 1036)) AS atende,
      s.setor
    FROM tab_intranet_usr u LEFT JOIN LATERAL (
      SELECT MIN(depto_desc) AS setor FROM tab_uni_colaborador c WHERE c.ativo AND (c.user_id = u.id
        OR (c.user_id IS NULL AND LTRIM(TRIM(u.matricula), '0') <> '' AND LTRIM(TRIM(c.matricula), '0') = LTRIM(TRIM(u.matricula), '0')))
      HAVING COUNT(*) = 1) s ON TRUE
    WHERE u.ativo ORDER BY u.nome`);
  return { solicitantes: rows.map(({ id, nome, setor }) => ({ id, nome, setor })), atendentes: rows.filter(u => u.atende).map(({ id, nome }) => ({ id, nome })) };
}

// Aberto = criado no período. Finalizado = Resolvido ou Encerrado, pela data da última resolução.
async function indicadores(Pg, { de, ate }) {
  if (!dataValida(String(de)) || !dataValida(String(ate)) || de > ate) throw erro(400, 'Período inválido.');
  const base = `WITH b AS (
    SELECT c.*, t.nome AS tipo_nome, r.nome AS resp_nome, (c.criado_em ${SP})::date AS dia_ab, (c.resolvido_em ${SP})::date AS dia_fim,
      (c.criado_em ${SP})::date BETWEEN $1::date AND $2::date AS ab,
      (c.status IN ('RESOLVIDO','ENCERRADO') AND (c.resolvido_em ${SP})::date BETWEEN $1::date AND $2::date) IS TRUE AS fim
    FROM tab_ti_chamado c JOIN tab_ti_chamado_tipo t ON t.codigo = c.tipo LEFT JOIN tab_intranet_usr r ON r.id = c.responsavel_id)`;
  const q = async (s) => (await Pg.pool.query(`${base} ${s}`, [de, ate])).rows;
  const horas = (campo) => `ROUND((AVG(EXTRACT(EPOCH FROM ${campo} - criado_em)) FILTER (WHERE fim) / 3600)::numeric, 1)::float`;
  const [g] = await q(`SELECT COUNT(*) FILTER (WHERE ab)::int AS abertos, COUNT(*) FILTER (WHERE fim)::int AS finalizados,
    ${horas('assumido_em')} AS assumir, ${horas('resolvido_em')} AS resolver,
    COUNT(*) FILTER (WHERE fim AND prazo IS NOT NULL)::int AS total, COUNT(*) FILTER (WHERE fim AND dia_fim <= prazo)::int AS dentro,
    COUNT(*) FILTER (WHERE fim AND prazo IS NOT NULL AND prazo <> prazo_original)::int AS alterados,
    ROUND(AVG(nota) FILTER (WHERE fim), 1)::float AS media, COUNT(nota) FILTER (WHERE fim)::int AS avaliacoes FROM b`);
  const grupo = (campo) => q(`SELECT ${campo} AS nome, COUNT(*) FILTER (WHERE ab)::int AS abertos, COUNT(*) FILTER (WHERE fim)::int AS finalizados
    FROM b WHERE ab OR fim GROUP BY 1 ORDER BY 2 DESC, 3 DESC, 1`);
  return {
    abertos: g.abertos, finalizados: g.finalizados, horasAssumir: g.assumir, horasResolver: g.resolver,
    noPrazo: { dentro: g.dentro, total: g.total, alterados: g.alterados }, nota: { media: g.media, avaliacoes: g.avaliacoes },
    porMes: await q(`SELECT mes, SUM(a)::int AS abertos, SUM(f)::int AS finalizados FROM (
      SELECT TO_CHAR(dia_ab, 'YYYY-MM') AS mes, 1 AS a, 0 AS f FROM b WHERE ab UNION ALL
      SELECT TO_CHAR(dia_fim, 'YYYY-MM'), 0, 1 FROM b WHERE fim) x GROUP BY 1 ORDER BY 1`),
    porTipo: await grupo('tipo_nome'), porSetor: await grupo('setor'),
    porResponsavel: await q('SELECT resp_nome AS nome, COUNT(*)::int AS finalizados FROM b WHERE fim GROUP BY 1 ORDER BY 2 DESC, 1')
  };
}

// ---------- tipos e configuração ----------
async function lerConfig(Pg) {
  const tipos = (await Pg.pool.query('SELECT codigo, nome, dias_prazo AS dias, ativo FROM tab_ti_chamado_tipo ORDER BY ordem')).rows;
  const c = (await Pg.pool.query(`SELECT valor FROM tab_ti_chamado_config WHERE chave = 'liberado'`)).rows[0];
  return { liberado: c?.valor === true, tipos };
}

async function tipos(Pg, { atendeTI }) {
  return (await lerConfig(Pg)).tipos.filter(t => (t.ativo || atendeTI) && Object.hasOwn(TIPOS, t.codigo))
    .map(t => ({ ...t, campos: TIPOS[t.codigo].campos, prazoDoCampo: TIPOS[t.codigo].prazoDoCampo || null }));
}

async function salvarConfig(Pg, { liberado, tipos: lista }) {
  if (typeof liberado !== 'boolean' || !Array.isArray(lista)) throw erro(400, 'Configuração inválida.');
  const limpos = lista.map(t => {
    const nome = String(t.nome || '').trim();
    if (!Object.hasOwn(TIPOS, String(t.codigo))) throw erro(400, 'Tipo inválido.');
    if (!nome || nome.length > 80) throw erro(400, 'Cada tipo precisa de um nome de até 80 caracteres.');
    if (t.dias !== null && !(Number.isInteger(t.dias) && t.dias >= 1 && t.dias <= 365)) throw erro(400, `${nome}: o prazo vai de 1 a 365 dias, ou vazio para sem prazo.`);
    return [t.codigo, nome, t.dias, t.ativo === true];
  });
  await Pg.withTransaction(async (client) => {
    for (const t of limpos) await client.query('UPDATE tab_ti_chamado_tipo SET nome = $2, dias_prazo = $3, ativo = $4 WHERE codigo = $1', t);
    await client.query(`INSERT INTO tab_ti_chamado_config (chave, valor) VALUES ('liberado', $1) ON CONFLICT (chave) DO UPDATE SET valor = EXCLUDED.valor`, [JSON.stringify(liberado)]);
  });
}

module.exports = { STATUS, contadores, meus, fila, detalhe, anexo, usuarios, indicadores, lerConfig, tipos, salvarConfig };
