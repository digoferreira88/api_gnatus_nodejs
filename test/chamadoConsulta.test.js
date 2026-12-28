// Listas, detalhe e indicadores dos chamados de TI (services/chamadoConsulta.js).
const { test, before, after, beforeEach, mock } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const T = require('./apoio/chamadoTeste');
const Email = require('../services/chamadoEmail');
const A = require('../services/chamadoAcoes');
const C = require('../services/chamadoConsulta');

const op = { skip: T.pular };
const [ana, bia, rui, lia] = [1, 2, 3, 4].map(T.ator);
let Pg;
const sql = (q, p) => Pg.pool.query(q, p).then(r => r.rows);
if (T.ligado) {
  before(async () => { Pg = await T.abrir('t_chamado_consulta'); mock.method(Email, 'processar', async () => ({})); });
  after(async () => { await Pg.pool.end(); });
  beforeEach(() => sql('TRUNCATE tab_ti_chamado RESTART IDENTITY CASCADE'));
}
const novo = async (x = {}) => (await A.abrir(Pg, { ator: ana, envioId: crypto.randomUUID(), tipo: 'SUPORTE', titulo: 'PC lento', descricao: 'Demora', respostas: {}, arquivos: [], ...x })).id;
const pdf = (nome) => ({ nome, caminho: `c/${nome}`, mime: 'application/pdf', tamanho: 1 });
const por = (id, campos) => sql(`UPDATE tab_ti_chamado SET ${Object.keys(campos).map((k, i) => `${k} = $${i + 2}`).join(',')} WHERE id = $1`, [id, ...Object.values(campos)]);

test('detalhe do dono não traz nada interno; o da TI traz', op, async () => {
  const id = await novo({ tipo: 'ACESSO', respostas: { sistemas: ['VPN'] }, arquivos: [pdf('meu.pdf')] });
  await A.responder(Pg, { ator: rui, id, texto: 'SEGREDO', interno: true, arquivos: [pdf('interno.pdf')] });
  await sql(`UPDATE tab_ti_chamado_email SET status = 'FALHA', erro = 'Graph'`);
  const dono = await C.detalhe(Pg, { ator: ana, id });
  assert.ok(!/SEGREDO|interno\.pdf|NOTA_INTERNA|Graph/.test(JSON.stringify(dono)));
  assert.ok(!('checklist' in dono) && !('emailsFalhos' in dono));
  assert.equal(dono.eventos[0].anexos[0].nome, 'meu.pdf');
  assert.deepEqual(dono.respostas, [{ rotulo: 'Quais acessos são necessários?', valor: 'VPN' }]);
  const ti = await C.detalhe(Pg, { ator: rui, id });
  assert.ok(/SEGREDO/.test(JSON.stringify(ti)));
  assert.equal(ti.checklist.length, 7);
  assert.equal(ti.emailsFalhos.length, 2);
});
test('nenhum caminho de arquivo no servidor sai no detalhe', op, async () => {
  const id = await novo({ arquivos: [pdf('meu.pdf')] });
  assert.ok(!JSON.stringify(await C.detalhe(Pg, { ator: rui, id })).includes('c/meu.pdf'));
});
test('detalhe e anexo de outro usuário, e anexo interno para o dono: 404', op, async () => {
  const id = await novo({ arquivos: [pdf('a.pdf')] });
  await A.responder(Pg, { ator: rui, id, texto: 'x', interno: true, arquivos: [pdf('i.pdf')] });
  const [a, i] = await sql('SELECT id FROM tab_ti_chamado_anexo ORDER BY id');
  await assert.rejects(C.detalhe(Pg, { ator: bia, id }), { status: 404 });
  await assert.rejects(C.anexo(Pg, { ator: bia, id: a.id }), { status: 404 });
  await assert.rejects(C.anexo(Pg, { ator: ana, id: i.id }), { status: 404 });
  assert.equal((await C.anexo(Pg, { ator: ana, id: a.id })).nome, 'a.pdf');
  assert.equal((await C.anexo(Pg, { ator: rui, id: i.id })).nome, 'i.pdf');
});
test('ações possíveis para cada um', op, async () => {
  const id = await novo();
  assert.deepEqual((await C.detalhe(Pg, { ator: ana, id })).pode, ['responder', 'cancelar']);
  assert.deepEqual((await C.detalhe(Pg, { ator: rui, id })).pode, ['responder', 'assumir', 'atualizar', 'resolver', 'cancelar']);
  await A.executar(Pg, { ator: rui, id, acao: 'resolver', dados: { solucao: 'ok' } });
  assert.deepEqual((await C.detalhe(Pg, { ator: ana, id })).pode, ['responder', 'confirmar', 'reabrir']);
  assert.deepEqual((await C.detalhe(Pg, { ator: rui, id })).pode, ['responder', 'encerrar', 'reabrir']);
  await A.executar(Pg, { ator: rui, id, acao: 'encerrar' });
  assert.deepEqual((await C.detalhe(Pg, { ator: ana, id })).pode, []);
  assert.deepEqual((await C.detalhe(Pg, { ator: rui, id })).pode, ['reabrir']);
});
test('contadores: os meus que esperam por mim; novos só para a TI', op, async () => {
  const a = await novo(); const b = await novo(); await novo(); await novo({ ator: bia });
  await A.responder(Pg, { ator: rui, id: a, texto: '?', aguardar: true });
  await A.executar(Pg, { ator: rui, id: b, acao: 'resolver', dados: { solucao: 'ok' } });
  assert.deepEqual(await C.contadores(Pg, ana), { meus: 2, novos: 0, assinaturas: 0 });
  assert.deepEqual(await C.contadores(Pg, rui), { meus: 0, novos: 2, assinaturas: 0 });
});
test('meus: só os do usuário, abertos (com Resolvido) e finalizados', op, async () => {
  const a = await novo(); const b = await novo(); await novo({ ator: bia });
  await A.executar(Pg, { ator: ana, id: a, acao: 'cancelar', dados: {} });
  await A.executar(Pg, { ator: rui, id: b, acao: 'resolver', dados: { solucao: 'ok' } });
  assert.deepEqual((await C.meus(Pg, 1, 'abertos')).map(c => c.id), [b]);
  assert.deepEqual((await C.meus(Pg, 1, 'finalizados')).map(c => c.id), [a]);
});
test('cartões e filtro por cartão', op, async () => {
  const ids = []; for (let i = 0; i < 6; i++) ids.push(await novo());
  await por(ids[1], { status: 'ORCAMENTO', responsavel_id: 3 });
  await por(ids[2], { status: 'APROVACAO', responsavel_id: 3 });
  await por(ids[3], { status: 'COMPRAS', responsavel_id: 4, prazo: '2020-01-01' });
  await por(ids[4], { status: 'RESOLVIDO', responsavel_id: 4, prazo: '2020-01-01' });
  await por(ids[5], { status: 'CANCELADO' });
  const { cartoes, itens } = await C.fila(Pg, { ator: rui, filtros: {} });
  assert.deepEqual(cartoes, { novos: 1, atendimento: 0, aguardando: 0, compra: 3, resolvidos: 1, atrasados: 1 });
  assert.equal(itens.length, 5);
  const de = async (f) => (await C.fila(Pg, { ator: rui, filtros: f })).itens.map(i => i.id).sort();
  assert.deepEqual(await de({ cartao: 'compra' }), [ids[1], ids[2], ids[3]]);
  assert.deepEqual(await de({ cartao: 'atrasados' }), [ids[3]]);
  assert.deepEqual(await de({ cartao: 'finalizados' }), [ids[5]]);
  assert.deepEqual(await de({ responsavel: 'eu' }), [ids[1], ids[2]]);
  assert.deepEqual(await de({ responsavel: 'ninguem' }), [ids[0]]);
  assert.deepEqual(await de({ responsavel: '4' }), [ids[3], ids[4]]);
});
test('ordem: atrasados, prioridade, prazo com nulos no fim, mais antigo', op, async () => {
  const [a, b, c, d, e] = [await novo(), await novo(), await novo(), await novo(), await novo()];
  await por(a, { prazo: null }); await por(b, { prazo: '2099-02-01' }); await por(c, { prazo: '2099-01-01' });
  await por(d, { prioridade: 'URGENTE', prazo: '2099-05-01' }); await por(e, { prioridade: 'BAIXA', prazo: '2020-01-01' });
  assert.deepEqual((await C.fila(Pg, { ator: rui, filtros: {} })).itens.map(i => i.id), [e, d, c, b, a]);
});
test('busca por número, título e solicitante; % e _ são texto; acha finalizado', op, async () => {
  const a = await novo({ titulo: '100% parado' }); const b = await novo({ ator: bia, titulo: 'VPN' });
  await A.executar(Pg, { ator: bia, id: b, acao: 'cancelar', dados: {} });
  const de = async (busca) => (await C.fila(Pg, { ator: rui, filtros: { busca } })).itens.map(i => i.id);
  assert.deepEqual(await de('%'), [a]);
  assert.deepEqual(await de('_'), []);
  assert.deepEqual(await de(`#${b}`), [b]);
  assert.deepEqual(await de('bia lima'), [b]);
  assert.deepEqual(await de("' OR 1=1"), []);
});
test('filtro inválido dá 400', op, async () => {
  for (const f of [{ cartao: 'x' }, { prioridade: 'x' }, { responsavel: 'x' }, { de: '2026-13-01' }]) await assert.rejects(C.fila(Pg, { ator: rui, filtros: f }), { status: 400 });
});
test('usuários: só ativos; atendentes têm 1036 ou 0', op, async () => {
  const u = await C.usuarios(Pg);
  assert.equal(u.solicitantes.length, 5);
  assert.deepEqual(u.atendentes.map(x => x.id).sort(), [3, 4, 5]);
  assert.deepEqual(Object.keys(u.solicitantes[0]).sort(), ['id', 'nome', 'setor']);
});
test('indicadores', op, async () => {
  const mk = async (x) => { const id = await novo(); await por(id, x); return id; };
  const fim = { status: 'ENCERRADO', responsavel_id: 3 };
  await mk({ ...fim, criado_em: '2026-10-01T12:00:00Z', assumido_em: '2026-10-01T14:00:00Z', resolvido_em: '2026-10-02T12:00:00Z', prazo: '2026-10-02', prazo_original: '2026-10-02', nota: 5 });
  // resolvido 23h de Brasília do dia do prazo: dentro do prazo
  await mk({ ...fim, status: 'RESOLVIDO', criado_em: '2026-10-01T12:00:00Z', assumido_em: '2026-10-01T16:00:00Z', resolvido_em: '2026-11-04T02:00:00Z', prazo: '2026-11-03', prazo_original: '2026-10-16' });
  await mk({ ...fim, criado_em: '2026-11-01T12:00:00Z', assumido_em: '2026-11-01T12:00:00Z', resolvido_em: '2026-11-10T12:00:00Z', prazo: '2026-11-05', prazo_original: '2026-11-05', nota: 2 });
  await mk({ ...fim, criado_em: '2026-11-01T12:00:00Z', assumido_em: '2026-11-01T12:00:00Z', resolvido_em: '2026-11-10T12:00:00Z', prazo: null, prazo_original: null });
  await mk({ status: 'CANCELADO', criado_em: '2026-11-01T12:00:00Z' });
  const r = await C.indicadores(Pg, { de: '2026-10-01', ate: '2026-11-30' });
  assert.deepEqual([r.abertos, r.finalizados], [5, 4]);
  assert.deepEqual(r.porMes, [{ mes: '2026-10', abertos: 2, finalizados: 1 }, { mes: '2026-11', abertos: 3, finalizados: 3 }]);
  assert.deepEqual(r.noPrazo, { dentro: 2, total: 3, alterados: 1 });
  assert.deepEqual(r.nota, { media: 3.5, avaliacoes: 2 });
  assert.equal(r.horasAssumir, 1.5);
  assert.deepEqual(r.porResponsavel, [{ nome: 'Rui TI', finalizados: 4 }]);
  assert.deepEqual(r.porTipo, [{ nome: 'Suporte técnico (help desk)', abertos: 5, finalizados: 4 }]);
  assert.deepEqual(r.porSetor, [{ nome: 'FISCAL', abertos: 5, finalizados: 4 }]);
  const vazio = await C.indicadores(Pg, { de: '2020-01-01', ate: '2020-01-31' });
  assert.deepEqual([vazio.abertos, vazio.horasResolver, vazio.nota.media], [0, null, null]);
});
test('configuração: grava tipos e chave; recusa valores errados sem gravar nada', op, async () => {
  await C.salvarConfig(Pg, { liberado: false, tipos: [{ codigo: 'ACESSO', nome: 'Acessos', dias: 3, ativo: true }, { codigo: 'EMAIL', nome: 'E-mail', dias: null, ativo: false }] });
  const c = await C.lerConfig(Pg);
  assert.equal(c.liberado, false);
  assert.deepEqual(c.tipos.find(t => t.codigo === 'ACESSO'), { codigo: 'ACESSO', nome: 'Acessos', dias: 3, ativo: true });
  assert.equal((await C.tipos(Pg, ana)).length, 14);
  assert.equal((await C.tipos(Pg, rui)).length, 15);
  for (const t of [{ dias: 0 }, { dias: 366 }, { dias: 2.5 }, { dias: '3' }, { nome: '' }, { codigo: 'NADA' }]) {
    await assert.rejects(C.salvarConfig(Pg, { liberado: true, tipos: [{ codigo: 'ACESSO', nome: 'X', dias: 3, ativo: true, ...t }] }), { status: 400 });
  }
  assert.equal((await C.lerConfig(Pg)).liberado, false);
});
