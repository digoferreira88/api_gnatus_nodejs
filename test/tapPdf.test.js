// PDF do TAP (services/tapPdf.js): conteúdo, marca de não aprovado, assinaturas e quebras.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { gerarPdf } = require('../services/tapPdf');
const { SECOES } = require('../services/tapModelo');
const { completo } = require('./apoio/tapCompleto');

const assinaturas = [['SOLICITANTE', 'Ana Souza'], ['GESTOR', 'Bia Lima'], ['SUPERVISOR_TI', 'Rui TI'], ['PATROCINADOR', 'Max Admin']]
  .map(([papel, nome]) => ({ papel, nome, decisao: 'APROVADO', decididoEm: '2026-12-29T01:30:00Z' }));
const doc = (extra = {}) => ({ codigo: 'TAP-TI-007', versao: '1.0', status: 'APROVADO', criadoEm: '2026-12-28T12:00:00Z', solicitante: 'Ana Souza',
  conteudo: completo(), pessoas: { 2: 'Bia Lima', 5: 'Max Admin' }, assinaturas, ...extra });

// Com compress: false o texto sai em hexadecimal (cp1252) dentro de [...] TJ.
async function textoDe(d) {
  const b = (await gerarPdf(d, { compress: false })).toString('latin1');
  const texto = [...b.matchAll(/\[((?:<[0-9a-f]*>|[\s\d.-])*)\] TJ/g)].map(m => [...m[1].matchAll(/<([0-9a-f]*)>/g)]
    .map(x => Buffer.from(x[1], 'hex').toString('latin1')).join('')).join(' ').replace(/\s+/g, ' ');
  return { texto, paginas: (b.match(/\/Type \/Page\b(?!s)/g) || []).length };
}

test('traz as 12 seções, o código, a versão e os valores', async () => {
  const { texto } = await textoDe(doc());
  for (const s of SECOES) assert.ok(texto.includes(`${s.numero}. ${s.titulo.toUpperCase()}`), s.titulo);
  for (const t of ['12. APROVAÇÃO E AUTORIZAÇÃO', 'TAP-TI-007', 'Versão 1.0', 'Portal do representante', 'Tecnologia da Informação',
    'Bia Lima', '30/06/2027', 'R$ 1.000,00', 'R$ 6.000,00', 'Investimento total', 'Status em tempo real']) assert.ok(texto.includes(t), t);
});
test('aprovado mostra nome, data e hora de Brasília das 4 assinaturas; sem a marca', async () => {
  const { texto } = await textoDe(doc());
  assert.equal((texto.match(/28\/12\/2026,? 22:30/g) || []).length, 4);
  assert.ok(!texto.includes('NÃO APROVADO'));
});
test('antes de aprovado é marcado em todas as páginas, com assinaturas pendentes ou reprovadas', async () => {
  const a = assinaturas.map((x, i) => (i === 1 ? { ...x, decisao: 'REPROVADO', motivo: 'Custo' } : i > 1 ? { ...x, decisao: null, decididoEm: null } : x));
  const { texto, paginas } = await textoDe(doc({ status: 'REPROVADO', assinaturas: a }));
  assert.ok((texto.match(/NÃO APROVADO/g) || []).length >= paginas);
  assert.ok(texto.includes('Reprovado') && texto.includes('Pendente'));
  const vazio = await textoDe(doc({ status: 'EM_ELABORACAO', assinaturas: [], conteudo: require('../services/tapModelo').inicial({ titulo: 'P', descricao: 'D', categoria: '', setor: 'TI', solicitante: 'A' }), pessoas: {} }));
  assert.ok(vazio.texto.includes('NÃO APROVADO'));
});
test('50 linhas e textos no limite: quebra página e nada some', async () => {
  const c = completo();
  c.entregaveis.itens = Array.from({ length: 50 }, (_, i) => ({ entregavel: `Item${i + 1}fim`, descricao: 'palavra '.repeat(62).trim(), aceite: 'x'.repeat(500) }));
  c.contexto.situacao = `${'texto longo '.repeat(830)}ULTIMA`;
  const { texto, paginas } = await textoDe(doc({ conteudo: c }));
  assert.ok(paginas > 8);
  for (let i = 1; i <= 50; i++) assert.ok(texto.includes(`Item${i}fim`), String(i));
  assert.ok(texto.includes('ULTIMA'));
  assert.equal(texto.replace(/[^x]/g, '').length >= 25000, true);
});
test('emoji e símbolo fora da fonte não quebram nem viram lixo', async () => {
  const c = completo();
  c.objetivos.geral = 'Meta “forte” – 50% 🚀 ação → ok ✓ ﬁm';
  const { texto } = await textoDe(doc({ conteudo: c }));
  assert.ok(/Meta .forte. . 50% ação -> ok fim/.test(texto), texto.match(/Meta.{40}/)?.[0]);
});
test('motivo longo da reprovação sai inteiro', async () => {
  const a = assinaturas.map((x, i) => (i === 1 ? { ...x, decisao: 'REPROVADO', motivo: `${'motivo '.repeat(1200)}FIMDOMOTIVO` } : x));
  const { texto } = await textoDe(doc({ status: 'REPROVADO', assinaturas: a }));
  assert.ok(texto.includes('FIMDOMOTIVO') && texto.includes('Motivo da reprovação, por Bia Lima'));
});
