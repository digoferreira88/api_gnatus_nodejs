// Espelho das NFS-e do Asaas (Sagil): o Protheus recebe uma cópia da nota (TES 793, chave
// já em F2_XNFSCHV) nas séries 4, SV e C. A NFS-e já existe: a intranet não pode listar
// nem emitir, senão sai uma segunda NFS-e da mesma venda.
const test = require('node:test');
const assert = require('node:assert');
const { emitirNota } = require('../services/nfseEmissao');
const { listarNotasServicoPeriodo, ehEspelho } = require('../services/nfseProtheus');
const fila = require('../resources/fiscal/fiscal.nfse-fila');

const CHAVE = '3'.repeat(50);
process.env.NFSE_AMBIENTE = 'producao';
delete process.env.NFSE_CLIENTES_EXCLUIDOS;
delete process.env.NFSE_EMISSAO_CORTE;

function appFalso({ marca = {}, notas = [], emitidas = [], temChave = true, falhaMarca = false, falhaItem = false }) {
  const log = [];
  return {
    log,
    services: {
      Protheus: { connectAndQuery: async (sql) => {
        log.push(sql);
        if (/COL_LENGTH/.test(sql)) return [{ tam: temChave ? 50 : null }];
        if (/FROM SF2010 f2 WITH \(READCOMMITTEDLOCK\)/.test(sql)) { if (falhaMarca) throw new Error('link caiu'); return marca ? [{ chave: marca.chave }] : []; }
        if (/FROM SD2010 d2 WITH \(READCOMMITTEDLOCK\)/.test(sql)) { if (falhaItem) throw new Error('deadlock'); return marca.tes_espelho ? [{ tes_espelho: 1 }] : []; }
        if (/F2_EMISSAO BETWEEN/.test(sql)) return notas;
        if (/FROM SA1010/.test(sql)) return [];
        if (/FROM SF2010/.test(sql)) return [];          // buscarNotaServico: para em NAO_ENCONTRADA
        throw new Error('consulta inesperada: ' + sql);
      } },
      Pg: { connectAndQuery: async (sql, p) => {
        log.push(sql);
        if (/INSERT INTO tab_nfse_emitida/.test(sql)) return emitidas.length ? [] : [{ id: 1 }];
        if (/UPDATE tab_nfse_emitida/.test(sql)) return [{ id: p.id, status: p.st }];
        if (/FROM tab_nfse_emitida/.test(sql)) return emitidas;
        throw new Error('consulta inesperada: ' + sql);
      } }
    }
  };
}
const nota = { serie: '4', doc: '000244', cliente: '171342', loja: '01', user: { EMAIL: 'teste' } };
const reservou = (app) => app.log.some((s) => /INSERT INTO tab_nfse_emitida/.test(s));

test('regra: TES 793 sempre é espelho; chave só quando a intranet não emitiu', () => {
  assert.strictEqual(ehEspelho({ tes_espelho: 1, chave: '' }, true), true);
  assert.strictEqual(ehEspelho({ tes_espelho: 0, chave: CHAVE }, false), true);
  assert.strictEqual(ehEspelho({ tes_espelho: 0, chave: CHAVE }, true), false);
  assert.strictEqual(ehEspelho({ tes_espelho: 0, chave: '  ' }, false), false);
});

for (const [nome, marca] of [['TES 793', { tes_espelho: 1, chave: '' }], ['chave sem emissão nossa', { tes_espelho: 0, chave: CHAVE }]]) {
  for (const serie of ['4', 'SV', 'C']) {
    test(`emissão recusa espelho (${nome}, série ${serie}) sem reservar`, async () => {
      const app = appFalso({ marca });
      const r = await emitirNota(app, { ...nota, serie });
      assert.strictEqual(r.ok, false);
      assert.strictEqual(r.erro, 'NFSE_ESPELHO');
      assert.strictEqual(reservou(app), false);
    });
  }
}

test('nota que a intranet já emitiu (chave do writeback) segue como já emitida', async () => {
  const app = appFalso({ marca: { tes_espelho: 0, chave: CHAVE }, emitidas: [{ id: 7, status: 'EMITIDA', nfse_chave: CHAVE }] });
  const r = await emitirNota(app, nota);
  assert.strictEqual(r.jaEmitida, true);
});

test('nota comum passa pela trava e segue o fluxo normal', async () => {
  const app = appFalso({ marca: { tes_espelho: 0, chave: '' } });
  const r = await emitirNota(app, nota);
  assert.strictEqual(r.erro, 'NAO_ENCONTRADA');
  assert.strictEqual(reservou(app), true);
});

test('sem conseguir conferir o espelho, não emite', async () => {
  const app = appFalso({ falhaMarca: true });
  await assert.rejects(emitirNota(app, nota), /link caiu/);
  assert.strictEqual(reservou(app), false);
});

test('falha ao ler os itens (ex.: vítima de deadlock) também não emite', async () => {
  const app = appFalso({ falhaItem: true, marca: { tes_espelho: 0, chave: '' } });
  await assert.rejects(emitirNota(app, nota), /deadlock/);
  assert.strictEqual(reservou(app), false);
});

test('checagem da emissão: SF2 antes da SD2, sem NOLOCK, com seek e prioridade baixa', async () => {
  const app = appFalso({ marca: { tes_espelho: 1, chave: '' } });
  await emitirNota(app, nota);
  const lidas = app.log.filter((s) => /FROM S[FD]2010/.test(s));
  assert.strictEqual(lidas.length, 2);
  assert.match(lidas[0], /FROM SF2010/);
  assert.match(lidas[1], /FROM SD2010/);
  for (const s of lidas) {
    assert.doesNotMatch(s, /NOLOCK/);
    assert.match(s, /READCOMMITTEDLOCK/);
    assert.match(s, /SET DEADLOCK_PRIORITY LOW/);
    assert.match(s, /_FILIAL = CAST\(@filial AS varchar\(2\)\)/);
    // parâmetro sem CAST vai como nvarchar e perde o índice
    assert.doesNotMatch(s.replace(/CAST\(@\w+ AS varchar\(\d\)\)/g, ''), /@\w/);
  }
  assert.match(lidas[1], /D2_TES = '793' AND d2\.D2_ORIGLAN = 'LF'/);
});

test('nota sem gravação confirmada não é emitida nem reservada', async () => {
  const app = appFalso({ marca: null });
  const r = await emitirNota(app, nota);
  assert.strictEqual(r.erro, 'NAO_ENCONTRADA');
  assert.strictEqual(reservou(app), false);
});

test('base sem F2_XNFSCHV (TESTE): a consulta não cita a coluna e a TES continua valendo', async () => {
  const app = appFalso({ temChave: false });
  await listarNotasServicoPeriodo(app.services.Protheus, { series: ['4'], inicio: '20261201', fim: '20261231' });
  const sql = app.log.find((s) => /F2_EMISSAO BETWEEN/.test(s));
  assert.doesNotMatch(sql, /RTRIM\(f2\.F2_XNFSCHV\)/);
  assert.match(sql, /D2_TES = '793' AND d2\.D2_ORIGLAN = 'LF'/);
});

test('Fila esconde os espelhos e mantém pendentes e emitidas', async () => {
  const base = { serie: '4', cliente: '1', loja: '01', emissao: '20261228', valbrut: 10 };
  const app = appFalso({
    notas: [
      { ...base, doc: '000001', tes_espelho: 1, chave: CHAVE },
      { ...base, doc: '000002', serie: 'SV', tes_espelho: 0, chave: CHAVE },
      { ...base, doc: '000003', tes_espelho: 0, chave: '' },
      { ...base, doc: '000004', tes_espelho: 0, chave: CHAVE }
    ],
    emitidas: [{ serie: '4', doc: '000004', cliente: '1', loja: '01', status: 'EMITIDA', nfse_chave: CHAVE }]
  });
  let corpo;
  const res = { status() { return this; }, json(x) { corpo = x; return x; } };
  await fila(app).handler({ query: {} }, res);
  assert.deepStrictEqual(corpo.docs.map((d) => [d.doc, d.status]).sort(), [['000003', 'NAO_EMITIDA'], ['000004', 'EMITIDA']]);
  assert.strictEqual(corpo.kpis.espelhos, 2);
  assert.strictEqual(corpo.kpis.valorTotal, 20);
});
