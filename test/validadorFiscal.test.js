// Validador Fiscal da Reforma — leitura, ponte com o Python e consultas da tela.
// A parte da ponte precisa de Python 3, direto (python3) ou por contêiner:
//   VALIDADOR_FISCAL_DOCKER=python:3.12-alpine npm test
// Sem nenhum dos dois, esses testes são pulados (e dizem isso).

const { test, before, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-'));
process.env.VALIDADOR_FISCAL_DIR = DIR;
const VF = require('../services/validadorFiscal');
const Planilha = require('../services/validadorFiscalPlanilha');
const ExcelJS = require('exceljs');

const temPython = !!process.env.VALIDADOR_FISCAL_DOCKER
  || /Python 3/.test(String(spawnSync(process.env.VALIDADOR_FISCAL_PYTHON || 'python3', ['--version']).stdout || ''));
const comPython = { skip: temPython ? false : 'sem Python 3 nesta máquina (use VALIDADOR_FISCAL_DOCKER)' };

// Protheus de mentira: responde pela tabela citada no SELECT.
function appFalso(tabelas = {}, { erroEm = [], atraso = 0 } = {}) {
  const consultas = [];
  return {
    consultas,
    services: {
      Protheus: {
        connectAndQuery: async (sql) => {
          consultas.push(sql);
          if (atraso) await new Promise((r) => setTimeout(r, atraso));
          if (/GETDATE\(\)/.test(sql)) return [{ AGORA: '2026-12-18 09:00:00' }];
          const tab = /FROM ([A-Z0-9]{3})010/.exec(sql)[1];
          if (erroEm.includes(tab)) throw new Error('The SELECT permission was denied');
          return tabelas[tab] || [];
        }
      }
    }
  };
}

beforeEach(() => { for (const f of fs.readdirSync(DIR)) fs.rmSync(path.join(DIR, f)); });

// ---------------------------------------------------------------- SQL
test('montarSql: só SELECT, sem registros excluídos e com o filtro entre parênteses', () => {
  assert.equal(
    VF.montarSql({ tabela: 'SB5', campos: ['B5_COD', 'B5_NBS'], where: "B5_NBS<>' '" }),
    "SELECT B5_COD, B5_NBS FROM SB5010 WITH (NOLOCK) WHERE D_E_L_E_T_ = ' ' AND (B5_NBS<>' ')");
  assert.equal(
    VF.montarSql({ tabela: 'SB1', campos: ['B1_COD'], where: null }),
    "SELECT B1_COD FROM SB1010 WITH (NOLOCK) WHERE D_E_L_E_T_ = ' '");
});

test('montarSql: recusa nome fora do padrão do Protheus e filtro com comando', () => {
  const ok = { tabela: 'SB1', campos: ['B1_COD'], where: null };
  for (const ruim of [
    { ...ok, tabela: 'SB1010 x' }, { ...ok, tabela: 'sys' }, { ...ok, campos: [] },
    { ...ok, campos: ['B1_COD, (SELECT 1)'] }, { ...ok, campos: ['*'] },
    { ...ok, where: "1=1; DELETE FROM SB1010" }, { ...ok, where: "1=1 -- x" }, { ...ok, where: '1=1 /* x */' },
    { ...ok, where: "B1_COD IN (SELECT B1_COD FROM SB1010)" }, { ...ok, where: "1=1) UNION (x" },
    { ...ok, where: 'EXEC xp_cmdshell' }, { ...ok, where: "1=1) OR (1=1" }, { ...ok, where: "B1_COD='a" }
  ]) assert.throws(() => VF.montarSql(ruim), /recusad/i, JSON.stringify(ruim));
});

test('montarSql: palavra proibida dentro de texto entre aspas não atrapalha', () => {
  assert.match(VF.montarSql({ tabela: 'CT1', campos: ['CT1_CONTA'], where: "CT1_DESC01 LIKE '%UPDATE; (x%'" }), /UPDATE; \(x/);
});

// ---------------------------------------------------------------- medir / cadastros
const VERIF = {
  id: 'c8', aba: 'cli', sev: 'warn', titulo: 'Órgão público sem ente: governamental/2026', unidade: ['cliente', 'clientes'],
  colunas: ['Cliente', 'Desde', 'Valor'], fmt: ['t', 'd', 'rs'], valor: true, fixo: false, rotina: 'Clientes',
  linhas: [
    { f: '01', c: ['000001/01', '20260105', 10.5], q: 1, n: 10.5, x: 0 },
    { f: '02', c: ['000002/01', '', 4], q: 2, n: 4, x: 0 },
    { f: '', c: ['todas', null, null], q: 1, n: 0, x: 0 }
  ]
};

test('medir: soma por filial e mantém as linhas que valem para todas', () => {
  assert.deepEqual((({ q, n, sit }) => ({ q, n, sit }))(VF.medir(VERIF, '')), { q: 4, n: 14.5, sit: 'warn' });
  assert.deepEqual((({ q, n }) => ({ q, n }))(VF.medir(VERIF, '01')), { q: 2, n: 10.5 });
  assert.equal(VF.medir({ ...VERIF, linhas: [] }, '').sit, 'ok');
  assert.equal(VF.medir({ ...VERIF, fixo: true, linhas: [] }, '').sit, 'warn');
});

const CAD = {
  versao: 1, gerado: '2026-12-18T09:00:00', listas: {},
  abas: {
    cli: {
      titulo: 'Clientes', unidade: ['cliente', 'clientes'], colunas: ['Código', 'Nome', 'CNPJ ou CPF', 'O que falta'],
      fmt: ['t', 't', 't', 't'], rotulos: { incompletos: 'Com cadastro incompleto', uso: 'Só os usados', uso_curto: 'usados em 2026' },
      campos: [{ k: 'ente', nome: 'Ente governamental', pct: null }, { k: 'ie', nome: 'Inscrição estadual', pct: 90 }],
      rotina: 'Clientes', escopo: 'Ativos.',
      registros: [
        { f: '01', c: ['000001', 'PREFEITURA DE SÃO JOSÉ', '12.345.678/0001-90', 'Ente'], k: ['ente'], u: 1 },
        { f: '01', c: ['000002', 'CLÍNICA BOA', '98.765.432/0001-10', ''], k: [], u: 0 },
        { f: '02', c: ['000003', 'CLÍNICA RUIM', '', 'IE'], k: ['ie'], u: 1 }
      ]
    }
  }
};
const gravarCad = () => fs.writeFileSync(path.join(DIR, 'cadastros.json'), JSON.stringify(CAD));

test('paginaCadastro: busca sem acento e por CNPJ sem pontuação, com contagem e página', () => {
  gravarCad();
  const r = VF.paginaCadastro({ aba: 'cli', q: 'sao jose' });
  assert.equal(r.total, 1);
  assert.equal(r.linhas[0].c[0], '000001');
  assert.equal(VF.paginaCadastro({ aba: 'cli', q: '98765432000110' }).linhas[0].c[0], '000002');
  const p = VF.paginaCadastro({ aba: 'cli', inicio: '1', qtd: '1' });
  assert.deepEqual([p.total, p.inicio, p.linhas.length, p.linhas[0].c[0]], [3, 1, 1, '000002']);
  assert.deepEqual(p.contagem, { todos: 3, incompletos: 2, uso: 2 });
  assert.deepEqual(p.resumo.cli, { todos: 3, incompletos: 2 });
  assert.equal('b' in p.linhas[0], false);
});

test('paginaCadastro: filtros de situação, uso e filial; parâmetro estranho cai no padrão', () => {
  gravarCad();
  const cod = (q) => VF.paginaCadastro({ aba: 'cli', ...q }).linhas.map((l) => l.c[0]);
  assert.deepEqual(cod({ sit: 'incompletos' }), ['000001', '000003']);
  assert.deepEqual(cod({ sit: 'campo:ente' }), ['000001']);
  assert.deepEqual(cod({ uso: '1', filial: '02' }), ['000003']);
  assert.deepEqual(cod({ sit: "x' OR 1=1", inicio: '-5', qtd: 'abc' }), ['000001', '000002', '000003']);
  assert.equal(VF.paginaCadastro({ aba: '__proto__' }), null);
});

test('filtro por campo: o texto diz se falta preencher ou se há valor a corrigir', () => {
  const cad = structuredClone(CAD);
  cad.abas.cli.campos.push({ k: 'tipo', nome: 'Tipo do cliente', pct: 95, medida: 'em ordem' }, { k: 'suframa', nome: 'Suframa', pct: 80, medida: 'em ordem' },
    { k: 'doc', nome: 'CNPJ ou CPF', pct: 99, medida: 'preenchido' });
  fs.writeFileSync(path.join(DIR, 'cadastros.json'), JSON.stringify(cad));
  const texto = (k) => VF.consultarCadastro({ aba: 'cli', sit: 'campo:' + k }).texto;
  assert.equal(texto('ente'), 'com ente governamental');
  assert.equal(texto('ie'), 'sem inscrição estadual');
  assert.equal(texto('doc'), 'sem CNPJ ou CPF');
  assert.equal(texto('tipo'), 'com tipo do cliente a corrigir');
  assert.equal(texto('suframa'), 'com Suframa a corrigir');
});

test('sem carga nenhuma: retrato e cadastros devolvem null', () => {
  assert.equal(VF.lerRetrato(), null);
  assert.equal(VF.paginaCadastro({ aba: 'cli' }), null);
  assert.deepEqual(VF.status(), { rodando: false, ok: null });
});

test('status "rodando" que ficou no disco de outra execução vira interrompida', () => {
  fs.writeFileSync(path.join(DIR, 'status.json'), JSON.stringify({ rodando: true, ok: null, etapa: 'Lendo Clientes' }));
  const s = VF.status();
  assert.equal(s.rodando, false);
  assert.equal(s.ok, false);
  assert.match(s.erro, /interrompida/);
});

// ---------------------------------------------------------------- planilhas
const abrir = async (buf) => { const wb = new ExcelJS.Workbook(); await wb.xlsx.load(buf); return wb; };

test('planilha das verificações: resumo, uma aba por verificação com registro, data como data', async () => {
  const retrato = { gerado: '2026-12-18T09:00:00', fonte: 'intranet', fonte_descricao: 'banco do Protheus', verificacoes: [
    VERIF, { ...VERIF, id: 'c8', titulo: VERIF.titulo }, { ...VERIF, id: 'c9', titulo: 'Sem registro', linhas: [] }] };
  const wb = await abrir(await Planilha.planilhaVerificacoes(retrato, { filial: '', id: '' }));
  assert.equal(wb.worksheets.length, 3);                      // resumo + 2 (a vazia não vira aba)
  assert.equal(new Set(wb.worksheets.map((w) => w.name)).size, 3);
  for (const w of wb.worksheets) assert.ok(w.name.length <= 31 && !/[[\]:*?/\\]/.test(w.name), w.name);
  const res = wb.getWorksheet('Resumo');
  assert.deepEqual(res.getRow(5).values.slice(1, 6), ['Clientes', VERIF.titulo, 'Atenção', 4, 14.5]);
  assert.equal(res.getRow(7).getCell(3).value, 'Em dia');
  const aba = wb.worksheets[1];
  assert.deepEqual(aba.getRow(1).values.slice(1), ['Cliente', 'Desde', 'Valor', 'Filial']);
  assert.equal(aba.getRow(2).getCell(2).value.toISOString().slice(0, 10), '2026-01-05');
  assert.equal(aba.getRow(4).getCell(4).value, 'todas');
  const so = await abrir(await Planilha.planilhaVerificacoes(retrato, { filial: '01', id: 'c9' }));
  assert.deepEqual(so.worksheets.map((w) => w.name), ['Resumo']);
});

test('planilha do cadastro: respeita o filtro e não deixa fórmula do cadastro executar', async () => {
  gravarCad();
  const d = VF.lerCadastros();
  const regs = [{ f: '01', c: ['=1+1', 'NOME', '', ''], k: [], u: 0 }];
  const wb = await abrir(await Planilha.planilhaCadastro(d, d.abas.cli, regs, 'todos'));
  const ws = wb.worksheets[0];
  assert.match(ws.getRow(2).getCell(1).value, /Filtro: todos\. 1 linha/);
  assert.equal(ws.getRow(5).getCell(1).value, '=1+1');
  assert.equal(ws.getRow(5).getCell(1).type, ExcelJS.ValueType.String);
});

// ---------------------------------------------------------------- ponte com o Python
before(() => { if (!temPython) console.log('# ponte: pulada, sem Python 3'); });

test('carga completa com tabelas vazias: 55 verificações e 4 cadastros gravados', comPython, async () => {
  const app = appFalso();
  const c = VF.iniciarCarga(app, { origem: 'teste' });
  assert.equal(c.iniciou, true);
  assert.equal(VF.status().rodando, true);
  const s = await c.fim;
  assert.equal(s.ok, true, s.erro);
  const r = VF.lerRetrato();
  assert.equal(r.verificacoes.length, 55);
  assert.equal(r.gerado, '2026-12-18T09:00:00');
  assert.equal(r.fonte, 'intranet');
  assert.deepEqual(Object.keys(VF.lerCadastros().abas).sort(), ['cli', 'forn', 'prod', 'regras']);
  assert.ok(app.consultas.every((q) => /^SELECT /.test(q)));
});

test('acento, espaço à direita e número do Protheus chegam certos ao cálculo', comPython, async () => {
  const app = appFalso({ SB1: [{ B1_COD: '0001  ', B1_DESC: 'CADEIRA ODONTOLÓGICA É  ', B1_TIPO: 'PA', B1_POSIPI: '', B1_ORIGEM: '0', B1_CODISS: ' ', B1_GRTRIB: ' ', B1_MSBLQL: '2' }] });
  assert.equal((await VF.iniciarCarga(app, {}).fim).ok, true);
  const l = VF.paginaCadastro({ aba: 'prod', q: 'odontologica' });
  assert.equal(l.total, 1);
  assert.ok(l.linhas[0].c.includes('CADEIRA ODONTOLÓGICA É'));
});

// Para o Protheus, ' 012635' e '012635' são dois produtos: o espaço do começo tem de chegar inteiro ao cálculo.
test('código com espaço no começo não se confunde com o código certo', comPython, async () => {
  const produto = (B1_COD) => ({ B1_COD, B1_DESC: 'RESINA', B1_TIPO: 'ME', B1_POSIPI: '', B1_ORIGEM: '0', B1_MSBLQL: '2' });
  assert.equal((await VF.iniciarCarga(appFalso({ SB1: [produto('012635 '), produto(' 012635 ')] }), {}).fim).ok, true);
  const linhas = VF.paginaCadastro({ aba: 'prod', q: '012635' }).linhas;
  assert.deepEqual(linhas.map((l) => l.c[0]).sort(), ['012635', '[espaço]012635']);
  assert.ok(linhas.find((l) => l.c[0] === '[espaço]012635').c.some((v) => /espaço no começo/.test(v)));
});

test('Zona Franca sem Suframa: revenda na c7 e clínica na c10, sem misturar', comPython, async () => {
  const cli = (A1_COD, mais) => ({ A1_COD, A1_LOJA: '01', A1_NOME: 'CLIENTE ' + A1_COD, A1_PESSOA: 'J', A1_CGC: '', A1_EST: 'AM', A1_COD_MUN: '02603', A1_CONTRIB: '2', A1_INSCR: '', A1_TIPO: 'F', A1_SUFRAMA: '', A1_PAIS: '105', A1_MSBLQL: '2', ...mais });
  const SA1 = [
    cli('000001', { A1_TIPO: 'R', A1_CONTRIB: '1', A1_INSCR: '123456789' }),
    cli('000002'),
    cli('000003', { A1_COD_MUN: '03536' }),   // Presidente Figueiredo
    cli('000004', { A1_TIPO: 'R', A1_CONTRIB: '1', A1_INSCR: '123456789', A1_SUFRAMA: '200000000' }),
    cli('000005', { A1_EST: 'SP', A1_COD_MUN: '05500' })
  ];
  const s = await VF.iniciarCarga(appFalso({ SA1 }), {}).fim;
  assert.equal(s.ok, true, s.erro);
  const v = (id) => VF.lerRetrato().verificacoes.find((x) => x.id === id);
  const nomes = (id) => v(id).linhas.map((l) => l.c[1]).sort();
  assert.deepEqual(nomes('c7'), ['CLIENTE 000001']);
  assert.deepEqual(nomes('c10'), ['CLIENTE 000002', 'CLIENTE 000003']);
});

test('k10: PIS/COFINS destacado na Zona Franca soma o nacional e deixa o importado de fora', comPython, async () => {
  const cli = (A1_COD, mais) => ({ A1_COD, A1_LOJA: '01', A1_NOME: 'CLIENTE ' + A1_COD, A1_PESSOA: 'J', A1_EST: 'AM', A1_COD_MUN: '02603', A1_CONTRIB: '2', A1_TIPO: 'F', A1_SUFRAMA: '', A1_MSBLQL: '2', ...mais });
  const item = (D2_CLIENTE, D2_DOC, mais) => ({ D2_CLIENTE, D2_LOJA: '01', D2_DOC, D2_SERIE: '1', D2_COD: '0001', D2_TES: '531', D2_CF: '6108', D2_TOTAL: 1000, D2_VALIMP5: 76, D2_VALIMP6: 16.5, D2_CLASFIS: '000', ...mais });
  const s = await VF.iniciarCarga(appFalso({
    SA1: [cli('000001'), cli('000002', { A1_EST: 'SP', A1_COD_MUN: '05500' })],
    SB1: [{ B1_COD: '0001', B1_DESC: 'CADEIRA', B1_TIPO: 'PA', B1_ORIGEM: '0', B1_MSBLQL: '2' }],
    SF4: [{ F4_CODIGO: '531', F4_CSTPIS: '01', F4_CSTCOF: '01' }],
    SD2: [item('000001', '000000001'), item('000001', '000000002', { D2_CLASFIS: '100' }), item('000001', '000000003', { D2_CF: '6933' }), item('000002', '000000004')]
  }), {}).fim;
  assert.equal(s.ok, true, s.erro);
  const v = VF.lerRetrato().verificacoes.find((x) => x.id === 'k10');
  assert.equal(v.linhas.length, 1);
  assert.deepEqual([v.linhas[0].c[1], ...v.linhas[0].c.slice(-3)], ['CLIENTE 000001', 1, 1000, 92.5]);
  assert.ok(JSON.stringify(v).includes('R$ 92,50 de PIS/COFINS'));   // o importado, só no texto
});

// A intranet não tem a planilha de correção do Validador do Diego. Se falhar depois de copiar uma versão nova, ver o LEIAME.
test('nenhum texto da tela manda usar a planilha de correção', comPython, async () => {
  assert.equal((await VF.iniciarCarga(appFalso(), {}).fim).ok, true);
  const citam = VF.lerRetrato().verificacoes.filter((v) => /planilha de corre/i.test(JSON.stringify(v))).map((v) => v.id);
  assert.deepEqual(citam, []);
});

// A carga.py original traz "60%%" na p1; corrigimos aqui. Se falhar depois de copiar uma versão nova, ver o LEIAME.
test('nenhum texto da tela sai com "%%", com e sem a classificação 200030', comPython, async () => {
  for (const [CKB, trecho] of [[[], 'ainda não está carregada'], [[{ CKB_CSTCCT: '200030' }], 'já traz a 200030']]) {
    assert.equal((await VF.iniciarCarga(appFalso({ CKB }), {}).fim).ok, true);
    const r = VF.lerRetrato();
    const p1 = JSON.stringify(r.verificacoes.find((v) => v.id === 'p1'));
    assert.ok(p1.includes(trecho), trecho);
    assert.match(p1, /redução de 60%[ )]/);
    assert.ok(!JSON.stringify(r).includes('%%'));
  }
});

test('tabela opcional sem acesso não derruba a carga e não vira "em dia"', comPython, async () => {
  const s = await VF.iniciarCarga(appFalso({}, { erroEm: ['SX6', 'SX2', 'CT1', 'CT5'] }), {}).fim;
  assert.equal(s.ok, true, s.erro);
  const r = VF.lerRetrato();
  assert.equal(r.tabelas.filter((t) => !t.lida).length, 4);
  for (const id of ['r12', 'r13', 'x7']) assert.ok(r.verificacoes.find((v) => v.id === id).linhas.length, id);
});

test('tabela obrigatória com erro: carga falha, diz qual e mantém os dados anteriores', comPython, async () => {
  fs.writeFileSync(path.join(DIR, 'snapshot.json'), JSON.stringify({ gerado: 'antes', verificacoes: [] }));
  const s = await VF.iniciarCarga(appFalso({}, { erroEm: ['SA1'] }), {}).fim;
  assert.equal(s.ok, false);
  assert.match(s.erro, /Clientes/);
  assert.equal(VF.lerRetrato().gerado, 'antes');
  assert.equal(VF.status().rodando, false);
});

test('segunda carga enquanto a primeira roda não inicia', comPython, async () => {
  const a = VF.iniciarCarga(appFalso({}, { atraso: 20 }), {});
  const b = VF.iniciarCarga(appFalso(), {});
  assert.equal(b.iniciou, false);
  await a.fim;
});

test('Python ausente: falha com mensagem para a tela, sem travar a próxima', async () => {
  const antes = { d: process.env.VALIDADOR_FISCAL_DOCKER, p: process.env.VALIDADOR_FISCAL_PYTHON };
  delete process.env.VALIDADOR_FISCAL_DOCKER;
  process.env.VALIDADOR_FISCAL_PYTHON = 'python-que-nao-existe';
  try {
    const s = await VF.iniciarCarga(appFalso(), {}).fim;
    assert.equal(s.ok, false);
    assert.match(s.erro, /Python/);
    assert.equal(VF.status().rodando, false);
  } finally {
    if (antes.d !== undefined) process.env.VALIDADOR_FISCAL_DOCKER = antes.d;
    if (antes.p !== undefined) process.env.VALIDADOR_FISCAL_PYTHON = antes.p; else delete process.env.VALIDADOR_FISCAL_PYTHON;
  }
});
