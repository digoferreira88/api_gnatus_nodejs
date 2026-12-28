// services/tapConsulta.js — leituras do TAP. Veem o termo: o solicitante, a TI e quem assina
// (este, só as versões em que assina, sem o histórico de alterações nem a conversa).
const M = require('./tapModelo');
const { podeEditar } = require('./tapAcoes');
const { FINAIS } = require('./chamadoRegras');

const naoAchou = () => Object.assign(new Error('Termo não encontrado.'), { status: 404 });
// Assinatura à espera de $1, na rodada em curso, com o chamado ainda aberto como projeto.
const PENDENTES = `FROM tab_ti_tap_assinatura a JOIN tab_ti_tap_versao v ON v.id = a.versao_id AND v.rodada = a.rodada
  JOIN tab_ti_tap t ON t.id = v.tap_id JOIN tab_ti_chamado c ON c.id = t.chamado_id JOIN tab_intranet_usr s ON s.id = c.solicitante_id
  WHERE a.usuario_id = $1 AND a.decisao IS NULL AND v.status = 'EM_APROVACAO' AND c.tipo = 'PROJETO' AND c.status NOT IN ('ENCERRADO','CANCELADO')`;

async function contarPendentes(Pg, userId) {
  return (await Pg.pool.query(`SELECT COUNT(DISTINCT v.id)::int AS n ${PENDENTES}`, [userId])).rows[0].n;
}
async function pendentes(Pg, userId) {
  const { rows } = await Pg.pool.query(`SELECT c.id AS "chamadoId", t.id AS tap, v.numero, c.titulo, s.nome AS solicitante, ARRAY_AGG(a.papel::text ORDER BY a.id) AS papeis
    ${PENDENTES} GROUP BY c.id, t.id, v.id, s.nome ORDER BY c.id`, [userId]);
  return rows.map(({ tap, numero, ...r }) => ({ ...r, codigo: M.codigo(tap), versao: M.rotuloVersao(numero) }));
}

async function resumo(Pg, chamadoId) {
  const v = (await Pg.pool.query(`SELECT t.id, v.numero, v.status FROM tab_ti_tap t JOIN tab_ti_tap_versao v ON v.tap_id = t.id
    JOIN tab_ti_chamado c ON c.id = t.chamado_id WHERE c.id = $1 AND c.tipo = 'PROJETO' ORDER BY v.numero DESC LIMIT 1`, [chamadoId])).rows[0];
  return v ? { codigo: M.codigo(v.id), versao: M.rotuloVersao(v.numero), status: v.status } : null;
}

async function pessoas(Pg) {
  const { rows } = await Pg.pool.query(`SELECT u.id, u.nome, s.setor FROM tab_intranet_usr u LEFT JOIN LATERAL (
      SELECT MIN(depto_desc) AS setor FROM tab_uni_colaborador c WHERE c.ativo AND (c.user_id = u.id
        OR (c.user_id IS NULL AND LTRIM(TRIM(u.matricula), '0') <> '' AND LTRIM(TRIM(c.matricula), '0') = LTRIM(TRIM(u.matricula), '0')))
      HAVING COUNT(*) = 1) s ON TRUE
    WHERE u.ativo ORDER BY u.nome`);
  return rows;
}

function acoes({ c, v, atual, dono, ti, minhas }) {
  if (!atual || c.tipo !== 'PROJETO' || FINAIS.includes(c.status)) return [];
  return [
    [podeEditar({ status: v.status, dono, ti }), 'editar'],
    [v.status === 'EM_ELABORACAO' && (dono || ti), 'enviar'],
    [v.status === 'EM_ANALISE' && ti, 'devolver'],
    [v.status === 'EM_ANALISE' && ti, 'assinatura'],
    [v.status === 'EM_APROVACAO' && minhas, 'assinar'],
    [v.status === 'EM_APROVACAO' && ti, 'retirar'],
    [v.status === 'REPROVADO' && ti, 'retomar'],
    [v.status === 'APROVADO' && ti, 'nova-versao']
  ].filter(([sim]) => sim).map(([, a]) => a);
}

async function ler(Pg, { ator, chamadoId, versao }) {
  const q = (sql, p) => Pg.pool.query(sql, p).then(r => r.rows);
  const [c] = await q(`SELECT c.id, c.titulo, c.tipo, c.status, c.solicitante_id, s.nome AS solicitante, t.id AS tap_id
    FROM tab_ti_chamado c JOIN tab_ti_tap t ON t.chamado_id = c.id JOIN tab_intranet_usr s ON s.id = c.solicitante_id WHERE c.id = $1`, [chamadoId]);
  if (!c) throw naoAchou();
  const dono = c.solicitante_id === ator.id;
  const ti = ator.atendeTI;
  const participa = dono || ti;
  const todas = await q(`SELECT v.*, EXISTS (SELECT 1 FROM tab_ti_tap_assinatura a WHERE a.versao_id = v.id AND a.usuario_id = $2) AS assino
    FROM tab_ti_tap_versao v WHERE v.tap_id = $1 ORDER BY v.numero`, [c.tap_id, ator.id]);
  const visiveis = todas.filter(v => participa || v.assino);
  const v = versao == null ? visiveis[visiveis.length - 1] : visiveis.find(x => String(x.numero) === String(versao));
  if (!v) throw naoAchou();

  const assinadas = (await q(`SELECT rodada, papel, nome, decisao, motivo, decidido_em AS "decididoEm", usuario_id = $2 AS minha
    FROM tab_ti_tap_assinatura WHERE versao_id = $1 ORDER BY rodada, id`, [v.id, ator.id]));
  // Em análise ou elaboração as assinaturas da rodada passada não valem mais: vão só para o histórico.
  const vale = ['EM_APROVACAO', 'APROVADO', 'REPROVADO'].includes(v.status);
  const daRodada = ({ rodada: _r, ...a }) => a;
  const assinaturas = vale ? assinadas.filter(a => a.rodada === v.rodada).map(daRodada) : [];
  const { patrocinador, gestor } = v.conteudo.identificacao;
  const nomes = await q('SELECT id, nome FROM tab_intranet_usr WHERE id = ANY($1)', [[patrocinador, gestor].filter(Boolean)]);

  const r = {
    chamadoId: c.id, titulo: c.titulo, solicitante: c.solicitante, codigo: M.codigo(c.tap_id), versao: M.rotuloVersao(v.numero), numero: v.numero,
    versaoId: v.id, rodada: v.rodada, status: v.status, motivo: v.motivo, criadoEm: v.criado_em, secoes: M.SECOES, papeis: M.PAPEIS, executor: M.EXECUTOR,
    conteudo: v.conteudo, revisoes: v.revisoes, total: M.totalInvestimento(v.conteudo), pessoas: Object.fromEntries(nomes.map(n => [n.id, n.nome])),
    pendencias: { envio: M.pendencias(v.conteudo, 3), assinatura: M.pendencias(v.conteudo, 11) }, assinaturas, participa,
    versoes: visiveis.map(x => ({ numero: x.numero, versao: M.rotuloVersao(x.numero), status: x.status, motivo: x.motivo, aprovadaEm: x.aprovada_em })),
    pode: acoes({ c, v, atual: v === todas[todas.length - 1], dono, ti, minhas: assinaturas.some(a => a.minha && !a.decisao) })
  };
  if (participa) {
    r.alteracoes = await q(`SELECT a.id, a.secao, a.da_ti AS "daTI", a.antes, a.depois, a.criado_em AS "criadoEm", u.nome AS autor
      FROM tab_ti_tap_alteracao a JOIN tab_intranet_usr u ON u.id = a.autor_id WHERE a.versao_id = $1 ORDER BY a.id DESC LIMIT 200`, [v.id]);
    r.rodadasAnteriores = assinadas.filter(a => a.decisao && (!vale || a.rodada !== v.rodada));
  }
  return r;
}

module.exports = { ler, resumo, pessoas, pendentes, contarPendentes };
