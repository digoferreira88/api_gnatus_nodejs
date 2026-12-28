// services/tapPdf.js — PDF do TAP no layout do modelo da TI (12 seções). Desenha a partir de
// SECOES. Enquanto não aprovado, todas as páginas trazem "NÃO APROVADO".
const PDFDocument = require('pdfkit');
const M = require('./tapModelo');

const AZUL = '#17457e';
const TEXTO = '#1a2740';
const CINZA = '#5b6b82';
const LINHA = '#c9d3e0';
const FUNDO = '#eef3f9';
const VERMELHO = '#b3261e';
const MARGEM = 48;
const TOPO = 74;
const STATUS = { EM_ELABORACAO: 'Em elaboração', EM_ANALISE: 'Em análise da TI', EM_APROVACAO: 'Em aprovação', APROVADO: 'Aprovado', REPROVADO: 'Reprovado' };

// A fonte padrão do PDF só tem os caracteres do cp1252: o resto vira equivalente ou sai.
const CP1252 = /[\n\u0020-\u007e\u00a0-\u00ff\u20ac\u201a\u0192\u201e\u2026\u2020\u2021\u02c6\u2030\u0160\u2039\u0152\u017d\u2018\u2019\u201c\u201d\u2022\u2013\u2014\u02dc\u2122\u0161\u203a\u0153\u017e\u0178]/;
const TROCAS = { '→': '->', '←': '<-', '⇒': '=>', '≥': '>=', '≤': '<=', '≠': '!=', '−': '-', '\t': '    ', '●': '•', '▪': '•' };
const limpo = (v) => [...String(v == null ? '' : v).normalize('NFC')].map(c => (CP1252.test(c) ? c : TROCAS[c]
  || [...c.normalize('NFKD')].filter(x => CP1252.test(x)).join(''))).join('').replace(/ {2,}/g, ' ');
const dataBR = (d) => (d ? d.split('-').reverse().join('/') : '');
const quando = (d) => {
  const p = Object.fromEntries(new Intl.DateTimeFormat('pt-BR', { timeZone: 'America/Sao_Paulo', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false })
    .formatToParts(new Date(d)).map(x => [x.type, x.value]));
  return `${p.day}/${p.month}/${p.year} ${p.hour}:${p.minute}`;
};
const reais = (c) => `R$ ${(c / 100).toLocaleString('pt-BR', { minimumFractionDigits: 2 })}`;

function gerarPdf(d, opcoes = {}) {
  const doc = new PDFDocument({ size: 'A4', bufferPages: true, margins: { top: TOPO, bottom: 58, left: MARGEM, right: MARGEM },
    info: { Title: limpo(`${d.codigo} v${d.versao}`), Author: 'Gnatus T.I.' }, ...opcoes });
  const partes = [];
  const fim = new Promise((ok, erro) => { doc.on('data', p => partes.push(p)); doc.on('end', () => ok(Buffer.concat(partes))); doc.on('error', erro); });
  const largura = doc.page.width - 2 * MARGEM;
  const base = () => doc.page.height - doc.page.margins.bottom;
  const espaco = (h) => { if (doc.y + h > base()) doc.addPage(); };
  const fonte = (negrito, tam, cor = TEXTO) => doc.font(negrito ? 'Helvetica-Bold' : 'Helvetica').fontSize(tam).fillColor(cor);

  const titulo = (t) => { doc.y += 10; espaco(70); fonte(true, 12, AZUL).text(limpo(t.toUpperCase()), MARGEM, doc.y, { width: largura }); doc.y += 5; };
  const rotulo = (t) => { espaco(40); fonte(true, 9.5).text(limpo(t), MARGEM, doc.y, { width: largura }); doc.y += 2; };
  const paragrafo = (t) => { fonte(false, 9.5, t ? TEXTO : CINZA).text(limpo(t) || 'Não preenchido', MARGEM, doc.y, { width: largura, lineGap: 1.5 }); doc.y += 7; };

  // colunas: [{ rotulo, peso, direita? }]; linhas: textos. Linha não se parte entre páginas; o cabeçalho se repete.
  function tabela(colunas, linhas, { cabecalho = true, total } = {}) {
    const soma = colunas.reduce((t, c) => t + c.peso, 0);
    const larg = colunas.map(c => (largura * c.peso) / soma);
    const desenhar = (celulas, { negrito = false, fundo, rotuloAzul = false } = {}) => {
      const txt = celulas.map(limpo);
      const chave = (i) => !cabecalho && i % 2 === 0;
      const h = Math.max(...txt.map((t, i) => fonte(negrito || chave(i), 9).heightOfString(t || ' ', { width: larg[i] - 12 }))) + 9;
      if (doc.y + h > base()) { doc.addPage(); if (cabecalho && !rotuloAzul) desenhar(colunas.map(c => c.rotulo), { negrito: true, fundo: FUNDO, rotuloAzul: true }); }
      const y = doc.y;
      let x = MARGEM;
      txt.forEach((t, i) => {
        if (fundo || chave(i)) doc.rect(x, y, larg[i], h).fill(fundo || FUNDO);
        doc.rect(x, y, larg[i], h).lineWidth(0.5).stroke(LINHA);
        fonte(negrito || chave(i), 9, rotuloAzul ? AZUL : TEXTO).text(t, x + 6, y + 5, { width: larg[i] - 12, align: colunas[i].direita ? 'right' : 'left' });
        x += larg[i];
      });
      doc.x = MARGEM; doc.y = y + h;
    };
    espaco(50);
    if (cabecalho) desenhar(colunas.map(c => c.rotulo), { negrito: true, fundo: FUNDO, rotuloAzul: true });
    linhas.forEach(l => desenhar(l));
    if (total) desenhar(total, { negrito: true, fundo: FUNDO });
    doc.y += 9;
  }

  const formatar = (c, v) => (c.tipo === 'data' ? dataBR(v) : c.tipo === 'dinheiro' ? (v == null ? '' : reais(v)) : c.tipo === 'pessoa' ? (v ? d.pessoas[v] || '' : '') : v || '');
  const doisADois = (pares) => {
    const linhas = [];
    for (let i = 0; i < pares.length; i += 2) linhas.push([...pares[i], ...(pares[i + 1] || ['', ''])]);
    tabela([{ peso: 24 }, { peso: 28 }, { peso: 22 }, { peso: 26 }], linhas, { cabecalho: false });
  };

  // ---------- capa curta ----------
  fonte(true, 17, AZUL).text('TERMO DE ABERTURA DE PROJETO – TAP', MARGEM, doc.y, { width: largura });
  doc.y += 8;
  doisADois([['Código do projeto', d.codigo], ['Versão', d.versao], ['Departamento', M.EXECUTOR], ['Data de abertura', quando(d.criadoEm).slice(0, 10)],
    ['Status', STATUS[d.status]], ['Solicitante', d.solicitante]]);
  if (d.status !== 'APROVADO') { fonte(true, 10, VERMELHO).text(limpo(`NÃO APROVADO: ${STATUS[d.status].toLowerCase()}. Este documento não autoriza o início do projeto.`), MARGEM, doc.y, { width: largura }); doc.y += 4; }

  // ---------- seções 1 a 11 ----------
  for (const s of M.SECOES) {
    titulo(`${s.numero}. ${s.titulo}`);
    const v = d.conteudo[s.id];
    if (s.id === 'identificacao') {
      doisADois([...s.campos.map(c => [c.rotulo, formatar(c, v[c.id])]), ['Departamento executor', M.EXECUTOR]]);
      continue;
    }
    if (s.id === 'governanca') { tabela([{ peso: 40 }, { peso: 60 }], s.campos.map(c => [c.rotulo, formatar(c, v[c.id])]), { cabecalho: false }); continue; }
    for (const c of s.campos) {
      if (s.campos.length > 1) rotulo(c.rotulo);
      if (c.tipo === 'itens') paragrafo(v[c.id].map(i => `• ${i}`).join('\n'));
      else if (c.tipo === 'tabela') {
        if (!v[c.id].length) { paragrafo(''); continue; }
        tabela(c.colunas.map(k => ({ rotulo: k.rotulo, peso: ['data', 'dinheiro', 'escolha'].includes(k.tipo) ? 18 : 41, direita: k.tipo === 'dinheiro' })),
          v[c.id].map(l => c.colunas.map(k => formatar(k, l[k.id]))),
          c.id === 'investimentos' ? { total: ['Investimento total', reais(M.totalInvestimento(d.conteudo))] } : {});
      } else paragrafo(formatar(c, v[c.id]));
    }
  }

  // ---------- 12: assinaturas ----------
  titulo('12. Aprovação e autorização');
  paragrafo('A aprovação deste documento formaliza a autorização para início do planejamento e execução do projeto, conforme escopo, objetivos, recursos e condições aqui estabelecidos.');
  tabela([{ rotulo: 'Responsável', peso: 28 }, { rotulo: 'Nome', peso: 28 }, { rotulo: 'Assinatura', peso: 26 }, { rotulo: 'Data', peso: 18 }],
    Object.entries(M.PAPEIS).map(([papel, nome]) => {
      const a = d.assinaturas.find(x => x.papel === papel);
      const assinatura = !a?.decisao ? 'Pendente' : a.decisao === 'APROVADO' ? 'Aprovado pela intranet' : 'Reprovado';
      return [nome, a ? a.nome : '', assinatura, a?.decididoEm ? quando(a.decididoEm) : ''];
    }));
  const reprovada = d.assinaturas.find(a => a.decisao === 'REPROVADO');
  if (reprovada) { rotulo(`Motivo da reprovação, por ${reprovada.nome}`); paragrafo(reprovada.motivo); }
  fonte(false, 8, CINZA).text('Assinaturas registradas na intranet com o login de cada responsável. Horário de Brasília.', MARGEM, doc.y, { width: largura });

  // ---------- cabeçalho e rodapé de todas as páginas ----------
  const { start, count } = doc.bufferedPageRange();
  for (let i = start; i < start + count; i++) {
    doc.switchToPage(i);
    const { top, bottom } = doc.page.margins;
    Object.assign(doc.page.margins, { top: 0, bottom: 0 });   // senão escrever na margem cria página
    const uma = (t, y, o) => doc.text(limpo(t), MARGEM, y, { width: largura, lineBreak: false, ...o });
    fonte(true, 9, AZUL); uma(`GNATUS   ${d.codigo}   Versão ${d.versao}`, 34);
    if (d.status !== 'APROVADO') { fonte(true, 9, VERMELHO); uma('NÃO APROVADO', 34, { align: 'right' }); }
    doc.moveTo(MARGEM, 52).lineTo(MARGEM + largura, 52).lineWidth(0.8).stroke(AZUL);
    fonte(false, 8, CINZA); uma(`Emitido em ${quando(new Date())}`, doc.page.height - 38);
    uma(`Página ${i - start + 1} de ${count}`, doc.page.height - 38, { align: 'right' });
    Object.assign(doc.page.margins, { top, bottom });
  }
  doc.end();
  return fim;
}

module.exports = { gerarPdf };
