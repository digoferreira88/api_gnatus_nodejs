// scripts/painel-regua-carga.js — traz para o ciclo dos cards (migration 161) os que
// já estavam CONCLUÍDOS quando a gravação começou: criados desde `reguaInicio`
// (01/12/2026) e fechados antes de a leitura agendada passar a acompanhá-los.
// Só lê o Pipefy. Pode rodar de novo: card já conhecido não é tocado.
//
// Uso (na pasta do backend):
//   node scripts/painel-regua-carga.js              diagnóstico: quanto custaria (perto de 3 chamadas)
//   node scripts/painel-regua-carga.js --aplicar    grava; para em 500 chamadas (--max=N muda)
//
// Dois jeitos de ler, escolhidos pelo diagnóstico:
//   FILTRO  allCards com filtro por data de criação: lê só o que interessa
//   FASES   todas as páginas das fases concluídas: caro, para o caso de o filtro não servir

const Regua = require('../services/painelRegua');

const CAMPOS = `id title due_date late expired createdAt updated_at finished_at done
  assignees { name } current_phase { id name }`;
const PAGINA = `pageInfo { hasNextPage endCursor } edges { node { ${CAMPOS} } }`;
const OPERADORES = ['gte', 'gt'];

const buscarFiltrado = async (gql, pipeId, operador, inicio, cursor) => (await gql(`query($p: ID!, $a: String) {
  allCards(pipeId: $p, first: 50, after: $a, filter: { field: "created_at", operator: ${operador}, value: "${inicio.toISOString()}" }) { ${PAGINA} } }`,
  { p: pipeId, a: cursor })).allCards;
const buscarFase = async (gql, faseId, cursor) => (await gql(`query($f: ID!, $a: String) {
  phase(id: $f) { cards(first: 50, after: $a) { ${PAGINA} } } }`, { f: faseId, a: cursor })).phase?.cards;

// pipes: [{ id, nome, fases: [{ id, concluidos }] }], só as fases de conclusão
async function diagnosticar({ gql, pipes, inicio }) {
  const paginas = pipes.flatMap(p => p.fases).reduce((s, f) => s + Math.ceil(f.concluidos / 50), 0);
  const fases = (motivo) => ({ modo: 'FASES', motivo, chamadasEstimadas: paginas });
  try {
    const t = await gql(`{ __type(name: "AdvancedSearchOperators") { enumValues { name } } }`);
    const nomes = (t.__type?.enumValues || []).map(e => e.name);
    const operador = OPERADORES.find(o => nomes.includes(o));
    if (!operador) return fases(`sem operador de data (existem: ${nomes.join(', ') || 'nenhum'})`);
    // Prova no pipe com mais concluídos: se o filtro for ignorado, aparece card antigo
    const maior = [...pipes].sort((a, b) => soma(b) - soma(a))[0];
    const r = await buscarFiltrado(gql, maior.id, operador, inicio, null);
    const datas = (r?.edges || []).map(e => new Date(e.node.createdAt));
    if (!datas.length) return fases(`a prova no pipe ${maior.nome} não devolveu card`);
    if (datas.some(d => d < inicio)) return fases('o Pipefy ignorou o filtro por data');
    return { modo: 'FILTRO', operador, chamadasEstimadas: pipes.length };
  } catch (e) { return fases(`o Pipefy recusou o filtro (${e.message})`); }
}
const soma = (p) => p.fases.reduce((s, f) => s + f.concluidos, 0);

// Grava página a página: se o teto interromper, o que já foi lido fica.
async function carregar({ gql, pipes, inicio, modo, operador, max, gravar }) {
  const total = { chamadas: 0, concluidos: 0, interrompido: false };
  const fontes = pipes.flatMap(p => (modo === 'FILTRO'
    ? [{ pipe: p, buscar: (c) => buscarFiltrado(gql, p.id, operador, inicio, c) }]
    : p.fases.filter(f => f.concluidos > 0).map(f => ({ pipe: p, buscar: (c) => buscarFase(gql, f.id, c) }))));
  for (const { pipe, buscar } of fontes) {
    let cursor = null;
    do {
      if (total.chamadas >= max) { total.interrompido = true; return total; }
      total.chamadas++;
      const pg = await buscar(cursor);
      const cards = (pg?.edges || []).map(e => e.node).filter(c => c.done === true && new Date(c.createdAt) >= inicio);
      if (cards.length) total.concluidos += await gravar(pipe.id, cards);
      cursor = pg?.pageInfo?.hasNextPage ? pg.pageInfo.endCursor : null;
    } while (cursor);
  }
  return total;
}

async function principal() {
  require('dotenv').config({ quiet: true });
  const Pg = require('../services/pg');
  const Gravar = require('../services/painelReguaGravar');
  const { gql } = require('../services/pipefyPainel');
  const aplicar = process.argv.includes('--aplicar');
  const max = Number((process.argv.find(a => a.startsWith('--max=')) || '').slice(6)) || 500;
  const cont = { n: 0 };
  const consultar = (q, v) => gql(q, v, cont);

  const inicio = await Gravar.lerInicio(Pg);
  const foraEnv = (process.env.PAINEL_PIPEFY_EXCLUIR || '').split(',').map(s => s.trim()).filter(Boolean);
  const doPainel = new Set((await Pg.connectAndQuery(`
    SELECT p.pipe_id FROM tab_painel_pipefy_pipe p
      LEFT JOIN tab_painel_pipe c ON c.pipe_id = p.pipe_id
     WHERE COALESCE(c.considerar, TRUE)`, {})).map(r => r.pipe_id).filter(id => !foraEnv.includes(id)));
  const org = await consultar(`query($org: ID!) { organization(id: $org) { pipes { id name phases { id done cards_count } } } }`,
    { org: String(process.env.PIPEFY_ORG_ID || '301239355').trim() });
  const pipes = org.organization.pipes.filter(p => doPainel.has(String(p.id))).map(p => ({
    id: String(p.id), nome: p.name, fases: p.phases.filter(f => f.done).map(f => ({ id: String(f.id), concluidos: f.cards_count || 0 }))
  }));

  const d = await diagnosticar({ gql: consultar, pipes, inicio });
  console.log(`Conta desde ${inicio.toISOString()} · ${pipes.length} pipes do painel`);
  pipes.forEach(p => console.log(`  ${p.nome}: ${soma(p)} card(s) em fase de conclusão, de qualquer data`));
  console.log(`Modo ${d.modo}${d.motivo ? ` — ${d.motivo}` : ''}`);
  console.log(`Custo da carga: ${d.modo === 'FILTRO' ? 'a partir de ' : ''}${d.chamadasEstimadas} chamadas (teto ${max}) · diagnóstico gastou ${cont.n}`);
  if (!aplicar) return console.log('Nada foi gravado. Para gravar: --aplicar');
  if (d.chamadasEstimadas > max) throw new Error(`a estimativa passa do teto de ${max} chamadas; nada foi gravado`);

  const r = await carregar({ gql: consultar, pipes, inicio, ...d, max, gravar: (id, cards) => Gravar.registrarConcluidos(Pg, id, cards) });
  console.log(`${r.concluidos} card(s) concluído(s) gravado(s) · ${r.chamadas} chamadas${r.interrompido ? ` · INTERROMPIDO no teto de ${max}: falta parte` : ''}`);
}

module.exports = { diagnosticar, carregar };

if (require.main === module) {
  principal().then(() => process.exit(0)).catch(e => { console.error('FALHA:', e.message); process.exit(1); });
}
