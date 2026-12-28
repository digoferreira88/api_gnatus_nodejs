// services/tapAcoes.js — tudo o que grava no TAP (Termo de Abertura de Projeto).
//
// Caminho: EM_ELABORACAO (solicitante) → EM_ANALISE (TI) → EM_APROVACAO (4 assinaturas) →
// APROVADO | REPROVADO. Só a TI manda para assinatura. Cada envio é uma rodada: voltar para
// análise faz as assinaturas recomeçarem. Depois de aprovado, só em nova versão.
// Trava sempre o chamado e depois a versão, o que também serializa as assinaturas.
const { isDeepStrictEqual } = require('util');
const { erro, limpo, textoObrigatorio, travar, usuario, alterar, registrar, emTransacao } = require('./chamadoBase');
const { FINAIS } = require('./chamadoRegras');
const M = require('./tapModelo');

const MUDOU = 'O termo mudou de situação. Atualize a página.';
const soTI = (ator) => { if (!ator.atendeTI) throw erro(403, 'Ação exclusiva da TI.'); };
const doTap = (v) => ({ codigo: M.codigo(v.tap_id), versao: M.rotuloVersao(v.numero) });

async function versaoAtual(client, chamadoId) {
  const { rows } = await client.query(`SELECT v.* FROM tab_ti_tap_versao v JOIN tab_ti_tap t ON t.id = v.tap_id
    WHERE t.chamado_id = $1 ORDER BY v.numero DESC LIMIT 1 FOR UPDATE OF v`, [chamadoId]);
  if (!rows[0]) throw erro(404, 'Este chamado não tem termo de abertura.');
  return rows[0];
}
function conferir(c, v, status) {
  if (c.tipo !== 'PROJETO' || FINAIS.includes(c.status)) throw erro(409, 'O chamado não está mais aberto como projeto. O termo só pode ser lido.');
  if (status && v.status !== status) throw erro(409, MUDOU);
}
const mudarStatus = (client, v, status) => client.query('UPDATE tab_ti_tap_versao SET status = $2 WHERE id = $1', [v.id, status]);

// Transação do solicitante ou da TI sobre a versão atual. Quem não é nenhum dos dois recebe 404.
const sobre = (Pg, { ator, chamadoId, status }, fn) => emTransacao(Pg, async (client) => {
  const c = await travar(client, chamadoId, ator);
  const v = await versaoAtual(client, chamadoId);
  conferir(c, v, status);
  const r = await fn(client, c, v);
  await alterar(client, chamadoId, {});
  return r;
});

// ---------- nascimento (dentro da transação de quem abre o chamado ou troca o tipo) ----------
async function criarTap(client, { chamadoId, ator }) {
  const t = (await client.query('INSERT INTO tab_ti_tap (chamado_id) VALUES ($1) ON CONFLICT (chamado_id) DO NOTHING RETURNING id', [chamadoId])).rows[0];
  if (!t) return;
  const c = (await client.query(`SELECT c.titulo, c.descricao, c.setor, c.respostas, u.nome AS solicitante FROM tab_ti_chamado c
    JOIN tab_intranet_usr u ON u.id = c.solicitante_id WHERE c.id = $1`, [chamadoId])).rows[0];
  await client.query(`INSERT INTO tab_ti_tap_versao (tap_id, numero, status, conteudo, criado_por) VALUES ($1, 0, 'EM_ELABORACAO', $2, $3)`,
    [t.id, JSON.stringify(M.inicial({ ...c, categoria: c.respostas.categoria || '' })), ator.id]);
}
async function travaTroca(client, chamadoId) {
  const { rows } = await client.query(`SELECT 1 FROM tab_ti_tap_versao v JOIN tab_ti_tap t ON t.id = v.tap_id
    WHERE t.chamado_id = $1 AND v.status IN ('EM_APROVACAO','APROVADO') LIMIT 1`, [chamadoId]);
  if (rows.length) throw erro(409, 'O termo de abertura já foi para assinatura. O tipo não pode mais mudar.');
}

async function travaSolicitante(client, chamadoId) {
  const { rows } = await client.query(`SELECT 1 FROM tab_ti_tap_versao v JOIN tab_ti_tap t ON t.id = v.tap_id
    WHERE t.chamado_id = $1 AND v.status = 'EM_APROVACAO' LIMIT 1`, [chamadoId]);
  if (rows.length) throw erro(409, 'O termo está em assinatura. Retire-o antes de trocar o solicitante.');
}

// ---------- edição ----------
const podeEditar = ({ status, dono, ti }) => (status === 'EM_ELABORACAO' && dono) || (status === 'EM_ANALISE' && ti);

async function salvarSecao(Pg, { ator, chamadoId, secao, valor, revisao }) {
  const novo = M.limparSecao(secao, valor);
  return sobre(Pg, { ator, chamadoId }, async (client, c, v) => {
    if (!podeEditar({ status: v.status, dono: c.solicitante_id === ator.id, ti: ator.atendeTI })) throw erro(409, 'O termo não pode ser editado por você nesta etapa.');
    const atual = v.revisoes[secao] || 0;
    if (revisao !== atual) throw erro(409, 'Outra pessoa salvou esta seção enquanto você editava.');
    const antes = v.conteudo[secao];
    if (isDeepStrictEqual(antes, novo)) return { revisao: atual };
    for (const campo of M.SECOES.find(s => s.id === secao).campos.filter(x => x.tipo === 'pessoa')) {
      const id = novo[campo.id];
      if (id && id !== antes[campo.id] && !(await usuario(client, id))?.ativo) throw erro(400, `${campo.rotulo}: escolha um usuário ativo da intranet.`);
    }
    await client.query('UPDATE tab_ti_tap_versao SET conteudo = conteudo || $2::jsonb, revisoes = revisoes || $3::jsonb WHERE id = $1',
      [v.id, JSON.stringify({ [secao]: novo }), JSON.stringify({ [secao]: atual + 1 })]);
    await client.query('INSERT INTO tab_ti_tap_alteracao (versao_id, secao, autor_id, da_ti, antes, depois) VALUES ($1,$2,$3,$4,$5,$6)',
      [v.id, secao, ator.id, v.status === 'EM_ANALISE', JSON.stringify(antes), JSON.stringify(novo)]);
    return { revisao: atual + 1 };
  });
}

const exigirCompleto = (conteudo, ate) => {
  const faltas = M.pendencias(conteudo, ate);
  if (faltas.length) throw erro(400, `Falta preencher: ${faltas.map(f => f.rotulo).join('; ')}.`);
};

// A TI pode puxar o termo incompleto: ela abre chamado em nome de colega e completa depois.
const enviarParaAnalise = (Pg, { ator, chamadoId }) => sobre(Pg, { ator, chamadoId, status: 'EM_ELABORACAO' }, async (client, c, v) => {
  if (!ator.atendeTI) exigirCompleto(v.conteudo, 3);
  await mudarStatus(client, v, 'EM_ANALISE');
  await registrar(client, { id: chamadoId, ator, tipo: 'TAP_ENVIADO', dados: { tap: doTap(v) } });
});

async function devolver(Pg, { ator, chamadoId, sugestoes }) {
  soTI(ator);
  const texto = textoObrigatorio(sugestoes, 'Escreva as sugestões para o solicitante.');
  return sobre(Pg, { ator, chamadoId, status: 'EM_ANALISE' }, async (client, _c, v) => {
    await mudarStatus(client, v, 'EM_ELABORACAO');
    await registrar(client, { id: chamadoId, ator, tipo: 'TAP_DEVOLVIDO', texto, dados: { tap: doTap(v) } });
  });
}

// ---------- assinatura ----------
async function enviarParaAssinatura(Pg, { ator, chamadoId, supervisorId }) {
  soTI(ator);
  return sobre(Pg, { ator, chamadoId, status: 'EM_ANALISE' }, async (client, c, v) => {
    exigirCompleto(v.conteudo, 11);
    if (!Number.isInteger(supervisorId)) throw erro(400, 'Escolha quem assina como supervisor de T.I.');
    const { gestor, patrocinador } = v.conteudo.identificacao;
    const assinantes = [];
    for (const [papel, id] of Object.entries({ SOLICITANTE: c.solicitante_id, GESTOR: gestor, SUPERVISOR_TI: supervisorId, PATROCINADOR: patrocinador })) {
      const u = await usuario(client, id);
      if (!u?.ativo) throw erro(400, `${M.PAPEIS[papel]}: ${u ? `${u.nome} não tem mais acesso à intranet` : 'pessoa não encontrada'}. ${papel === 'SOLICITANTE' ? 'Troque o solicitante no chamado' : 'Indique outra pessoa'}.`);
      assinantes.push({ papel, ...u });
    }
    const rodada = v.rodada + 1;
    await client.query(`UPDATE tab_ti_tap_versao SET status = 'EM_APROVACAO', rodada = $2 WHERE id = $1`, [v.id, rodada]);
    for (const a of assinantes) {
      await client.query('INSERT INTO tab_ti_tap_assinatura (versao_id, rodada, papel, usuario_id, nome) VALUES ($1,$2,$3,$4,$5)', [v.id, rodada, a.papel, a.id, a.nome]);
    }
    await registrar(client, { id: chamadoId, ator, tipo: 'TAP_EM_ASSINATURA', dados: { tap: doTap(v) }, avisos: porPessoa(assinantes) });
  });
}
// Um aviso por pessoa, com todos os papéis dela.
const porPessoa = (lista) => [...new Set(lista.map(a => a.id))].map(id => {
  const dela = lista.filter(a => a.id === id);
  return { para: dela[0].email, papeis: dela.map(a => a.papel) };
});

async function assinar(Pg, { ator, chamadoId, versaoId, rodada, papel, decisao, motivo }) {
  if (!Object.hasOwn(M.PAPEIS, String(papel)) || !['APROVADO', 'REPROVADO'].includes(decisao)) throw erro(400, 'Assinatura inválida.');
  const porque = decisao === 'REPROVADO' ? textoObrigatorio(motivo, 'Informe o motivo da reprovação.') : null;
  return emTransacao(Pg, async (client) => {
    // Quem assina pode não ser dono nem TI: o acesso é conferido abaixo, pela assinatura.
    const c = await travar(client, chamadoId, { ...ator, atendeTI: true });
    const v = await versaoAtual(client, chamadoId);
    const participa = ator.atendeTI || c.solicitante_id === ator.id || (await client.query(`SELECT 1 FROM tab_ti_tap_assinatura a
      JOIN tab_ti_tap_versao x ON x.id = a.versao_id WHERE x.tap_id = $1 AND a.usuario_id = $2 LIMIT 1`, [v.tap_id, ator.id])).rows.length;
    if (!participa) throw erro(404, 'Chamado não encontrado.');
    conferir(c, v, 'EM_APROVACAO');
    if (v.id !== versaoId || v.rodada !== rodada) throw erro(409, MUDOU);
    const { rows } = await client.query('SELECT * FROM tab_ti_tap_assinatura WHERE versao_id = $1 AND rodada = $2', [v.id, rodada]);
    const minha = rows.find(a => a.papel === papel);
    if (!minha || minha.usuario_id !== ator.id) throw erro(403, 'Esta assinatura é de outra pessoa.');
    if (minha.decisao) throw erro(409, 'Você já assinou neste papel.');
    await client.query('UPDATE tab_ti_tap_assinatura SET decisao = $2, motivo = $3, decidido_em = NOW() WHERE id = $1', [minha.id, decisao, porque]);

    const dados = { tap: doTap(v), papel };
    if (decisao === 'REPROVADO') {
      await mudarStatus(client, v, 'REPROVADO');
      await registrar(client, { id: chamadoId, ator, tipo: 'TAP_REPROVADO', dados: { ...dados, motivo: porque } });
    } else if (rows.some(a => a.id !== minha.id && !a.decisao)) {
      await registrar(client, { id: chamadoId, ator, tipo: 'TAP_ASSINADO', dados });
    } else {
      await client.query(`UPDATE tab_ti_tap_versao SET status = 'APROVADO', aprovada_em = NOW() WHERE id = $1`, [v.id]);
      const prazo = v.conteudo.identificacao.conclusao;
      if (prazo !== c.prazo) {
        dados.mudancas = { prazo: { de: c.prazo, para: prazo } };
        await alterar(client, chamadoId, { prazo, ...(!c.prazo_original && { prazo_original: prazo }) });
      }
      await registrar(client, { id: chamadoId, ator, tipo: 'TAP_APROVADO', dados });
    }
    await alterar(client, chamadoId, {});
  });
}

async function retirar(Pg, { ator, chamadoId, motivo }) {
  soTI(ator);
  const porque = textoObrigatorio(motivo, 'Informe o motivo.');
  return sobre(Pg, { ator, chamadoId, status: 'EM_APROVACAO' }, async (client, _c, v) => {
    const { rows } = await client.query(`SELECT u.id, u.email, a.papel FROM tab_ti_tap_assinatura a JOIN tab_intranet_usr u ON u.id = a.usuario_id
      WHERE a.versao_id = $1 AND a.rodada = $2 AND a.decisao IS NULL AND u.ativo`, [v.id, v.rodada]);
    await mudarStatus(client, v, 'EM_ANALISE');
    await registrar(client, { id: chamadoId, ator, tipo: 'TAP_RETIRADO', dados: { tap: doTap(v), motivo: porque }, avisos: porPessoa(rows) });
  });
}

async function retomar(Pg, { ator, chamadoId }) {
  soTI(ator);
  return sobre(Pg, { ator, chamadoId, status: 'REPROVADO' }, async (client, _c, v) => {
    await mudarStatus(client, v, 'EM_ANALISE');
    await registrar(client, { id: chamadoId, ator, tipo: 'TAP_RETOMADO', dados: { tap: doTap(v) }, acontecimento: null });
  });
}

async function novaVersao(Pg, { ator, chamadoId, motivo }) {
  soTI(ator);
  const porque = textoObrigatorio(limpo(motivo), 'Informe o motivo da nova versão.');
  return sobre(Pg, { ator, chamadoId, status: 'APROVADO' }, async (client, _c, v) => {
    await client.query(`INSERT INTO tab_ti_tap_versao (tap_id, numero, status, conteudo, motivo, criado_por) VALUES ($1,$2,'EM_ANALISE',$3,$4,$5)`,
      [v.tap_id, v.numero + 1, JSON.stringify(v.conteudo), porque, ator.id]);
    await registrar(client, { id: chamadoId, ator, tipo: 'TAP_NOVA_VERSAO', dados: { tap: doTap({ ...v, numero: v.numero + 1 }), motivo: porque } });
  });
}

module.exports = { criarTap, travaTroca, travaSolicitante, podeEditar, salvarSecao, enviarParaAnalise, devolver, enviarParaAssinatura, assinar, retirar, retomar, novaVersao };
