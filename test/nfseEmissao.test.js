// Cadastro do tomador incompleto no Protheus.
// Caso real (09/12/2026): NF 4/000175, pedido 093230, cliente 000004/01 CARLOS LOUREIRO
// NETO sem A1_CGC e sem A1_CEP. A DPS saiu com <CNPJ/> e <CEP/> vazios e o Sefin
// recusou 4 vezes com E1235 "Falha no esquema XML do DF-e" — que não diz ao fiscal o
// que corrigir. Agora a intranet barra antes de enviar e aponta o cadastro.
const test = require('node:test');
const assert = require('node:assert');
const { emitirNota, pendenciasTomador, config, resolverCtribNac, cTribMunDe } = require('../services/nfseEmissao');

// Pedido do fiscal de 10/12/2026 (docs/fiscal): padrões novos e as chaves para desligar.
const comEnv = (vars, fn) => {
  const antes = {};
  for (const k of Object.keys(vars)) { antes[k] = process.env[k]; if (vars[k] == null) delete process.env[k]; else process.env[k] = vars[k]; }
  try { return fn(); } finally { for (const k of Object.keys(vars)) { if (antes[k] == null) delete process.env[k]; else process.env[k] = antes[k]; } }
};
const ENV_LIMPO = { NFSE_PTOTTRIB_FED: null, NFSE_PISCOFINS: null, NFSE_PISCOFINS_CST: null, NFSE_PIS_ALIQ: null, NFSE_COFINS_ALIQ: null, NFSE_PISCOFINS_TPRET: null, NFSE_IBSCBS: null };

test('padrão: federal 6,15, PIS/COFINS CST 01 0,65/3,00 não retidos, IBS/CBS ligado', () => {
  const { cfg } = comEnv(ENV_LIMPO, () => config());
  assert.strictEqual(cfg.pTotTribFed, 6.15);
  assert.deepStrictEqual(cfg.pisCofins, { cst: '01', aliqPis: 0.65, aliqCofins: 3, tpRet: '0' });
  assert.strictEqual(cfg.ibsCbs, true);
});

test('NFSE_IBSCBS=0 e NFSE_PISCOFINS=0 desligam; env vazia não zera alíquota', () => {
  const { cfg } = comEnv({ ...ENV_LIMPO, NFSE_IBSCBS: '0', NFSE_PISCOFINS: '0', NFSE_PTOTTRIB_FED: '' }, () => config());
  assert.strictEqual(cfg.ibsCbs, false);
  assert.strictEqual(cfg.pisCofins, null);
  assert.strictEqual(cfg.pTotTribFed, 6.15);
});

test('produtos novos 012736/012737 (franquia) resolvem 17.08.01 → municipal 170, NBS e indicador', () => {
  for (const codigo of ['012736', '012737']) {
    const r = resolverCtribNac({ itens: [{ codigo, valorTotal: 100 }] });
    assert.strictEqual(r.ctribnac, '170801');
    assert.strictEqual(r.nbs, '1.1103.22.00');
    assert.strictEqual(r.cIndOp, '100301');
    assert.strictEqual(r.aliqIss, 0.05);
  }
  assert.deepStrictEqual(cTribMunDe('170801'), { cTribMun: '170' });
});

const tomadorOk = { cpfCnpj: '11144477735', cep: '04568020', uf: 'SP', codMunicipio: '50308' };

test('tomador completo não tem pendência (CPF, CNPJ e máscaras)', () => {
  assert.deepStrictEqual(pendenciasTomador(tomadorOk), []);
  assert.deepStrictEqual(pendenciasTomador({ ...tomadorOk, cpfCnpj: '09.609.356/0001-00', cep: '14780-000' }), []);
  assert.deepStrictEqual(pendenciasTomador({ ...tomadorOk, cpfCnpj: '111.444.777-35' }), []);
});

test('aponta CPF/CNPJ e CEP vazios', () => {
  assert.deepStrictEqual(pendenciasTomador({ ...tomadorOk, cpfCnpj: '', cep: '' }), ['sem CPF/CNPJ', 'sem CEP']);
});

test('aponta CPF/CNPJ e CEP com número de dígitos errado', () => {
  assert.deepStrictEqual(pendenciasTomador({ ...tomadorOk, cpfCnpj: '1234567', cep: '1478' }),
    ['CPF/CNPJ inválido (7 dígitos)', 'CEP inválido (4 dígitos)']);
});

test('aponta município sem código', () => {
  assert.deepStrictEqual(pendenciasTomador({ ...tomadorOk, codMunicipio: '' }), ['sem município (A1_COD_MUN/A1_EST)']);
});

// Protheus e Postgres falsos com os dados reais da 4/000175.
function protheusFalso() {
  return {
    connectAndQuery: async (sql) => {
      if (/COL_LENGTH/.test(sql)) return [{ tam: 50 }];
      if (/FROM SD2010 d2 WITH \(READCOMMITTEDLOCK\)/.test(sql)) return [];   // sem marca de espelho
      if (/FROM SF2010/.test(sql)) return [{ doc: '000175', serie: '4', emissao: '20261209', cliente: '000004', loja: '01', valbrut: 1728 }];
      if (/FROM SA1010/.test(sql)) return [{ nome: 'CARLOS LOUREIRO NETO', cgc: '', pessoa: 'F', endereco: 'RUA SAMUEL MORSE, 120 CJ 164', bairro: 'BROOKLIN', codmun: '50308', uf: 'SP', cep: '', im: '', email: 'loureiro.neto@uol.com.br' }];
      if (/FROM SD2010/.test(sql)) return [{ item: '01', cod: '010072', quant: 1, total: 569, pedido: '093230', descricao: 'SERVIÇO DE INSTALAÇÃO CONSULTÓRIOS', codiss: '', tipo: 'SV', aliqiss: 0, tribmun: '' }];
      throw new Error('consulta inesperada: ' + sql.slice(0, 60));
    }
  };
}
function pgFalso(gravados) {
  return {
    connectAndQuery: async (sql, p) => {
      if (/INSERT INTO tab_nfse_emitida/.test(sql)) return [{ id: 709 }];
      if (/UPDATE tab_nfse_emitida/.test(sql)) { gravados.push(p); return [{ id: p.id, status: p.st }]; }
      throw new Error('consulta inesperada: ' + sql.slice(0, 60));
    }
  };
}

test('emissão para cliente sem CPF/CEP não vai ao Sefin e grava o motivo', async () => {
  const gravados = [];
  const app = { services: { Protheus: protheusFalso(), Pg: pgFalso(gravados) } };
  const r = await emitirNota(app, { serie: '4', doc: '000175', cliente: '000004', loja: '01', user: { EMAIL: 'teste' } });

  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.erro, 'CADASTRO_CLIENTE');
  assert.strictEqual(gravados.length, 1);
  const g = gravados[0];
  assert.strictEqual(g.st, 'ERRO');
  assert.strictEqual(g.dpsxml, null, 'não pode ter montado/enviado a DPS');
  const erro = JSON.parse(g.err)[0];
  assert.strictEqual(erro.Codigo, 'CADASTRO_CLIENTE');
  assert.strictEqual(erro.Descricao,
    'Cadastro do cliente 000004/01 incompleto no Protheus: sem CPF/CNPJ, sem CEP. Corrija o cadastro (SA1) e emita de novo — não precisa refaturar.');
});
