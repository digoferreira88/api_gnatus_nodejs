// "Informar chave": marca como EMITIDA a nota cuja NFS-e já existe no portal nacional. Vale
// para tentativa rejeitada (por id) e para nota que nunca passou pela intranet (pela nota).
const test = require('node:test');
const assert = require('node:assert');

process.env.NFSE_AMBIENTE = 'producao';
process.env.NFSE_CNPJ = '09609356000100';
delete process.env.NFSE_CLIENTES_EXCLUIDOS;
// Nada de Protheus nem auditoria de verdade: troca ANTES de carregar as rotas, que guardam a
// referência das funções.
const writebacks = [];
require('../services/nfseWriteback').gravarAposEmissao = async (app, id) => { writebacks.push(id); };
require('../services/auditoria').registrar = () => {};
let situacao;   // o que o sistema nacional responde sobre a NFS-e (Error = fora do ar)
require('../services/nfseDistribuicaoAdn').consultarSituacao = async () => { if (situacao instanceof Error) throw situacao; return situacao; };
const rota = require('../resources/fiscal/fiscal.nfse-informar-chave');
const danfse = require('../resources/fiscal/fiscal.nfse-danfse');

const CHAVE = '350550022096093560001000000000000251261270000HHHN5';   // NFS-e 251, 12/2026
const NOTA = { serie: '4', doc: '000251', cliente: '171342', loja: '01' };
const PEDIDO = { ...NOTA, chave: CHAVE, emissao: '2026-12-22' };
const linha = (o) => ({ id: 1, filial: '01', ...NOTA, ambiente: 'producao', status: 'REJEITADA', nfse_chave: null, cliente_nome: 'X', valor: 10, ...o });

// `linhas` = conteúdo de tab_nfse_emitida; `marca` = o que o Protheus diz da nota (null = não existe);
// `excluidas` = números que saíram do Protheus.
function appFalso({ linhas = [], marca = { chave: '' }, excluidas = [], protheusFora = false, conflito = false } = {}) {
  const gravou = [];
  const daNota = (p) => (r) => r.serie === p.s && r.doc === p.d && r.cliente === p.cli && r.loja === p.l;
  return {
    gravou,
    services: {
      Protheus: { connectAndQuery: async (sql, p) => {
        if (protheusFora) throw new Error('link caiu');
        if (/COL_LENGTH/.test(sql)) return [{ tam: 50 }];
        if (/SF2010 f2 WITH \(READCOMMITTEDLOCK\)/.test(sql)) return marca && !excluidas.includes(p.doc) ? [{ chave: marca.chave }] : [];
        if (/SD2010 d2 WITH \(READCOMMITTEDLOCK\)/.test(sql)) return marca.tes_espelho ? [{ tes_espelho: 1 }] : [];
        if (/FROM SF2010/.test(sql)) return [{ ...NOTA, emissao: '20261222', valbrut: 350.5 }];
        if (/FROM SA1010/.test(sql)) return [{ nome: 'CLINICA TESTE', cgc: '12345678000199' }];
        if (/FROM SD2010/.test(sql)) return [{ item: '01', cod: 'S1', quant: 1, total: 350.5, descricao: 'SERVICO' }];
        throw new Error('consulta inesperada: ' + sql);
      } },
      Pg: { connectAndQuery: async (sql, p) => {
        if (/^\s*INSERT INTO tab_nfse_emitida/.test(sql)) {
          if (conflito) return [];
          gravou.push({ tipo: 'INSERT', ...p });
          return [{ id: 900, status: 'EMITIDA', nfse_chave: p.c, writeback: 'PENDENTE' }];
        }
        if (/^\s*UPDATE tab_nfse_emitida/.test(sql)) {
          if (conflito) return [];
          gravou.push({ tipo: 'UPDATE', ...p });
          return [{ id: p.id, status: 'EMITIDA', nfse_chave: p.c, writeback: 'PENDENTE' }];
        }
        if (/nfse_chave\s*=\s*@c/.test(sql)) return linhas.filter((r) => r.nfse_chave === p.c && r.id !== p.id);
        if (/WHERE id\s*=\s*@id/.test(sql)) return linhas.filter((r) => r.id === p.id);
        if (/FROM tab_nfse_emitida/.test(sql)) {
          return linhas.filter(daNota(p)).filter((r) => (p.a ? r.ambiente === p.a : true))
            .filter((r) => (/status='EMITIDA'/.test(sql) ? r.status === 'EMITIDA' && r.id !== p.id : true)).sort((a, b) => b.id - a.id);
        }
        throw new Error('consulta inesperada: ' + sql);
      } }
    }
  };
}

async function informar(app, body) {
  const r = { http: 200 };
  const res = { status(c) { r.http = c; return res; }, json(b) { r.body = b; return res; } };
  await rota(app).handler({ body, user: [{ EMAIL: 'fiscal@teste' }] }, res);
  return r;
}
const recusou = (app, r, http, texto) => {
  assert.strictEqual(r.http, http, JSON.stringify(r.body));
  assert.match(r.body.message, texto);
  assert.deepStrictEqual(app.gravou, []);
};

test('tentativa rejeitada (por id) aceita a chave com letras do portal', async () => {
  const app = appFalso({ linhas: [linha({ id: 7 })] });
  const r = await informar(app, { id: 7, chave: CHAVE });
  assert.strictEqual(r.http, 200, JSON.stringify(r.body));
  assert.strictEqual(r.body.chave, CHAVE);
  assert.deepStrictEqual(app.gravou.map((g) => [g.tipo, g.id]), [['UPDATE', 7]]);
});

test('nota que nunca passou pela intranet vira EMITIDA e a chave segue para o Protheus', async () => {
  const app = appFalso();
  writebacks.length = 0;
  const r = await informar(app, PEDIDO);
  assert.strictEqual(r.http, 200, JSON.stringify(r.body));
  assert.deepStrictEqual([r.body.id, r.body.status, r.body.chave, r.body.writebackAuto], [900, 'EMITIDA', CHAVE, true]);
  assert.deepStrictEqual(writebacks, [900]);
  const [g] = app.gravou;
  assert.deepStrictEqual([g.tipo, g.nome, g.val], ['INSERT', 'CLINICA TESTE', 350.5]);
});

test('a data gravada é a da emissão no portal, não a do registro', async () => {
  const app = appFalso();
  const r = await informar(app, PEDIDO);
  assert.strictEqual(r.http, 200, JSON.stringify(r.body));
  assert.strictEqual(new Date(app.gravou[0].em).toISOString(), '2026-12-22T15:00:00.000Z');   // meio-dia em Brasília
});

test('nota com tentativas rejeitadas aproveita a mais recente em vez de criar outra linha', async () => {
  const app = appFalso({ linhas: [linha({ id: 3 }), linha({ id: 8, status: 'ERRO' })] });
  const r = await informar(app, PEDIDO);
  assert.strictEqual(r.http, 200, JSON.stringify(r.body));
  assert.deepStrictEqual(app.gravou.map((g) => [g.tipo, g.id]), [['UPDATE', 8]]);
});

test('nota de cliente com emissão suspensa pode ser registrada', async () => {
  process.env.NFSE_CLIENTES_EXCLUIDOS = '171342|01';
  try { assert.strictEqual((await informar(appFalso(), PEDIDO)).http, 200); } finally { delete process.env.NFSE_CLIENTES_EXCLUIDOS; }
});

for (const [nome, marca] of [['TES 793', { chave: '', tes_espelho: 1 }], ['chave no Protheus sem emissão nossa', { chave: '3'.repeat(50) }]]) {
  test(`cópia do Asaas é recusada (${nome}): registrar tiraria a proteção`, async () => {
    const app = appFalso({ marca });
    recusou(app, await informar(app, PEDIDO), 409, /fora da intranet/);
  });
}

test('nota que não está no Protheus não é registrada', async () => {
  const app = appFalso({ marca: null });
  recusou(app, await informar(app, PEDIDO), 404, /não encontrada/);
});

test('sem conseguir ler o Protheus, não registra nada', async () => {
  const app = appFalso({ protheusFora: true });
  recusou(app, await informar(app, PEDIDO), 500, /link caiu/);
});

test('chave que já está em outra nota é recusada', async () => {
  const app = appFalso({ linhas: [linha({ id: 5, doc: '000252', status: 'EMITIDA', nfse_chave: CHAVE })] });
  recusou(app, await informar(app, PEDIDO), 409, /já está registrada/);
});

// Nota refeita: excluída no Protheus e faturada de novo com outro número. A NFS-e continua
// valendo e ficou presa à nota antiga; informar a chave na nota nova passa a NFS-e para ela.
const xmlNfse = ({ cnpj = '12345678000199', valor = '350.50' } = {}) => `<NFSe><toma><CNPJ>${cnpj}</CNPJ></toma><vServ>${valor}</vServ></NFSe>`;
const ANTIGA = linha({ id: 802, doc: '000250', status: 'EMITIDA', nfse_chave: CHAVE });
const refeita = (o) => { situacao = { xml: xmlNfse(), baixa: '' }; return appFalso({ linhas: [ANTIGA], excluidas: ['000250'], ...o }); };

test('nota refeita: a NFS-e passa da nota excluída para a nova e a chave segue para o Protheus', async () => {
  const app = refeita();
  writebacks.length = 0;
  const r = await informar(app, PEDIDO);
  assert.strictEqual(r.http, 200, JSON.stringify(r.body));
  assert.deepStrictEqual([r.body.id, r.body.status, r.body.chave, r.body.transferidaDe], [802, 'EMITIDA', CHAVE, '4/000250']);
  assert.deepStrictEqual(app.gravou.map((g) => [g.tipo, g.id, g.s, g.d]), [['UPDATE', 802, '4', '000251']]);
  assert.deepStrictEqual(writebacks, [802]);
});

test('nota refeita que já teve tentativa rejeitada também recebe a NFS-e', async () => {
  const app = refeita({ linhas: [ANTIGA, linha({ id: 805 })] });
  const r = await informar(app, { id: 805, chave: CHAVE });
  assert.strictEqual(r.http, 200, JSON.stringify(r.body));
  assert.deepStrictEqual(app.gravou.map((g) => [g.tipo, g.id, g.d]), [['UPDATE', 802, '000251']]);
});

test('a NFS-e de uma nota que continua no Protheus não muda de nota', async () => {
  const app = refeita({ excluidas: [] });
  recusou(app, await informar(app, PEDIDO), 409, /000250, que continua no Protheus/);
});

test('NFS-e cancelada ou substituída não passa para a nota refeita', async () => {
  for (const baixa of ['CANCELAMENTO', 'CANCELAMENTO_POR_SUBSTITUICAO']) {
    const app = refeita();
    situacao = { xml: xmlNfse(), baixa };
    recusou(app, await informar(app, PEDIDO), 409, /cancelada ou substituída/);
  }
});

test('NFS-e de outro cliente ou de outro valor não passa para a nota refeita', async () => {
  for (const outro of [{ cnpj: '99999999000199' }, { valor: '10.00' }]) {
    const app = refeita();
    situacao = { xml: xmlNfse(outro), baixa: '' };
    recusou(app, await informar(app, PEDIDO), 409, /cliente ou o valor/);
  }
});

test('sem confirmação do sistema nacional, a NFS-e não passa', async () => {
  for (const [resposta, http] of [[new Error('timeout'), 502], [null, 409]]) {
    const app = refeita();
    situacao = resposta;
    recusou(app, await informar(app, PEDIDO), http, /sistema nacional/);
  }
});

test('cópia do Asaas não recebe a NFS-e de outra nota', async () => {
  const app = refeita({ linhas: [ANTIGA, linha({ id: 805 })], marca: { chave: '', tes_espelho: 1 } });
  recusou(app, await informar(app, { id: 805, chave: CHAVE }), 409, /fora da intranet/);
});

test('chave de outro ambiente, em duas notas ou sem emissão concluída não passa', async () => {
  for (const linhas of [[{ ...ANTIGA, ambiente: 'homologacao' }], [ANTIGA, { ...ANTIGA, id: 803, doc: '000249' }], [{ ...ANTIGA, status: 'ERRO' }]]) {
    const app = refeita({ linhas, excluidas: ['000249', '000250'] });
    recusou(app, await informar(app, PEDIDO), 409, /já está registrada/);
  }
});

test('se a linha mudar no meio do caminho, nada é passado', async () => {
  const app = refeita({ conflito: true });
  recusou(app, await informar(app, PEDIDO), 409, /Recarregue a tela/);
});

test('nota já emitida ou com emissão em andamento é recusada', async () => {
  for (const [status, texto] of [['EMITIDA', /já está EMITIDA/], ['PENDENTE', /em andamento/]]) {
    const app = appFalso({ linhas: [linha({ id: 4, status }), linha({ id: 6 })] });
    recusou(app, await informar(app, PEDIDO), 409, texto);
  }
});

test('se a emissão começar no mesmo instante, o índice único decide e nada é registrado', async () => {
  const app = appFalso({ conflito: true });
  recusou(app, await informar(app, PEDIDO), 409, /emissão ativa/);
});

test('pela nota, a data de emissão é obrigatória e tem de ser do mês da chave', async () => {
  for (const [emissao, texto] of [['', /data de emissão/i], ['2026-11-30', /12\/2026/]]) {
    const app = appFalso();
    recusou(app, await informar(app, { ...PEDIDO, emissao }), 400, texto);
  }
});

test('pedido sem id e sem a nota completa é recusado', async () => {
  const app = appFalso();
  recusou(app, await informar(app, { chave: CHAVE, serie: '4', doc: '000251', emissao: '2026-12-22' }), 400, /nota/i);
});

test('a impressão tira o número da chave quando não há XML da NFS-e', async () => {
  let html = '';
  const res = { status() { return res; }, json(b) { html = JSON.stringify(b); }, setHeader() {}, send(h) { html = h; } };
  await danfse(appFalso({ linhas: [linha({ id: 9, status: 'EMITIDA', nfse_chave: CHAVE })] })).handler({ query: { id: 9 } }, res);
  assert.match(html, /<b>Número:<\/b> 251</);
});

test('a impressão sem XML mostra só o dia da emissão (a hora não é conhecida)', async () => {
  let html = '';
  const res = { status() { return res; }, json(b) { html = JSON.stringify(b); }, setHeader() {}, send(h) { html = h; } };
  const emitida = linha({ id: 9, status: 'EMITIDA', nfse_chave: CHAVE, emitido_em: new Date('2026-12-22T01:30:00Z') });   // 21/12 22:30 em Brasília
  await danfse(appFalso({ linhas: [emitida] })).handler({ query: { id: 9 } }, res);
  assert.match(html, /<b>Autorização:<\/b> 21\/12\/2026</);
});
