// services/validadorFiscalPlanilha.js — exportações .xlsx do Validador Fiscal.
// Mesmo conteúdo das planilhas do servidor.py do Diego, com exceljs.

const ExcelJS = require('exceljs');
const { medir } = require('./validadorFiscal');

const ABAS = { prod: 'Produtos', forn: 'Fornecedores', cli: 'Clientes', regras: 'Regras fiscais', cred: 'Créditos e impostos', fin: 'Financeiro' };
const SEV = { crit: 'Crítico', warn: 'Atenção', info: 'Informativo', ok: 'Em dia', cal: 'Em calibração' };
const FORMATOS = { rs: '#,##0.00', rs0: '#,##0', int: '#,##0', d: 'dd/mm/yyyy', pct: '0.00"%"' };
const FUNDO = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF2F2F2' } };

const quando = (iso) => String(iso || '').replace(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}:\d{2}).*/, '$3/$2/$1 às $4');

function valor(v, fmt) {
  if (v === '' || v == null) return null;
  if (fmt === 'd' && /^\d{8}$/.test(v)) return new Date(Date.UTC(+v.slice(0, 4), +v.slice(4, 6) - 1, +v.slice(6, 8)));
  return v;
}

function cabecalho(ws, linha) {
  ws.getRow(linha).eachCell((c) => { c.font = { bold: true }; c.fill = FUNDO; });
  ws.views = [{ state: 'frozen', ySplit: linha }];
}

// Tabela a partir da linha `topo`: cabeçalho, filtro, formatos e largura das colunas.
function tabela(ws, topo, colunas, fmt, linhas) {
  ws.getRow(topo).values = colunas;
  linhas.forEach((l) => ws.addRow(l.map((v, j) => valor(v, fmt[j]))));
  cabecalho(ws, topo);
  colunas.forEach((titulo, j) => {
    const col = ws.getColumn(j + 1);
    if (FORMATOS[fmt[j]]) col.numFmt = FORMATOS[fmt[j]];
    const maior = linhas.slice(0, 300).reduce((m, l) => Math.max(m, String(l[j] ?? '').length), titulo.length);
    col.width = Math.min(maior + 2, 60);
  });
  ws.autoFilter = { from: { row: topo, column: 1 }, to: { row: topo + linhas.length, column: colunas.length } };
}

function nomeAba(v, usados) {
  const base = `${v.id} ${v.titulo}`.replace(/[[\]:*?/\\]/g, ' ').slice(0, 31).trim();
  let nome = base;
  for (let i = 2; usados.has(nome.toLowerCase()); i++) nome = `${base.slice(0, 28)} ${i}`;
  usados.add(nome.toLowerCase());
  return nome;
}

async function planilhaVerificacoes(retrato, { filial = '', id = '' } = {}) {
  const wb = new ExcelJS.Workbook();
  const verifs = retrato.verificacoes.filter((v) => !id || v.id === id).map((v) => ({ v, m: medir(v, filial) }));

  const ws = wb.addWorksheet('Resumo');
  ws.addRow(['Validador Fiscal da Reforma Tributária']).font = { bold: true, size: 13 };
  ws.addRow([`Dados de ${quando(retrato.gerado)} (${retrato.fonte_descricao || retrato.fonte}). Filial: ${filial || 'todas'}.`]);
  ws.addRow([]);
  ws.addRow(['Aba', 'Verificação', 'Situação', 'Quantidade', 'Valor (R$)', 'No Protheus']);
  cabecalho(ws, 4);
  for (const { v, m } of verifs) {
    ws.addRow([ABAS[v.aba] || v.aba, v.titulo, SEV[m.sit], m.q, v.valor ? Math.round(m.n * 100) / 100 : null, v.rotina])
      .getCell(5).numFmt = '#,##0.00';
  }
  [20, 52, 15, 12, 18, 44].forEach((w, i) => { ws.getColumn(i + 1).width = w; });

  const usados = new Set(['resumo']);
  for (const { v, m } of verifs) {
    if (!m.linhas.length) continue;
    tabela(wb.addWorksheet(nomeAba(v, usados)), 1, [...v.colunas, 'Filial'], [...v.fmt, 't'], m.linhas.map((l) => [...l.c, l.f || 'todas']));
  }
  return Buffer.from(await wb.xlsx.writeBuffer());
}

async function planilhaCadastro(d, a, regs, textoFiltro) {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet(a.titulo.slice(0, 31));
  ws.addRow([`Validador Fiscal: cadastro de ${a.titulo.toLowerCase()}`]).font = { bold: true, size: 13 };
  ws.addRow([`Dados de ${quando(d.gerado)}. Filtro: ${textoFiltro}. ${regs.length.toLocaleString('pt-BR')} ${regs.length === 1 ? 'linha' : 'linhas'}.`]);
  ws.addRow([]);
  tabela(ws, 4, a.colunas, a.fmt, regs.map((r) => r.c));
  return Buffer.from(await wb.xlsx.writeBuffer());
}

module.exports = { planilhaVerificacoes, planilhaCadastro };
