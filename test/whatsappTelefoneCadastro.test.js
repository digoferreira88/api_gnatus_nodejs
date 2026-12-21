// Telefone da SA1 com zero à esquerda no DDD ("017"): a cobrança por WhatsApp e o disparo
// de boletos têm de tirar o zero, senão o número fica inválido e o cliente não recebe.
// Banco, e-mail e Suri simulados; a normalização do telefone é a de verdade.
// Rodar:  npm test

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const raiz = path.join(__dirname, '..');

const { normalizePhone } = require('../services/suri');

test('cobrança: DDD com zero à esquerda vira telefone válido', () => {
  const { extrairTelefone } = require('../services/scheduler');
  const fone = extrairTelefone({ ddd: '017', dddcel: '017', tel_fixo: '99999-8888' }, { normalizePhone });
  assert.equal(fone, '5517999998888');
});

test('cobrança: DDD sem zero segue igual', () => {
  const { extrairTelefone } = require('../services/scheduler');
  const fone = extrairTelefone({ ddd: '17', dddcel: '', tel_fixo: '33221234' }, { normalizePhone });
  assert.equal(fone, '551733221234');
});

// Dispara 1 boleto só por WhatsApp e devolve os telefones que chegaram à Suri.
async function telefonesDoDisparo({ ddd, tel }) {
  const falso = (rel, exports) => { require.cache[path.join(raiz, rel)] = { exports, loaded: true, id: rel }; };
  falso('middlewares/requirePerm.js', () => () => (q, r, n) => n());
  falso('services/auditoria.js', { registrar: () => {} });
  falso('services/emailService.js', { SENDER_COBRANCA: 'cobranca@teste', sendEmail: async () => { throw new Error('não era para mandar e-mail'); } });
  process.env.SURI_TPL_BOLETO = 'tpl-teste';

  const boleto = {
    id: 1, id_lote: 45, prefixo: 'PED', numero: '083451', parcela: '01', cliente_cod: 'C1', cliente_loja: '01',
    nosso_numero: '08345211', status_banco: 'REGISTRADO', disparado_em: null, disparado_em_txt: '', canais_disparo: null,
    cliente_nome: 'Cliente 1', valor: 101, vencimento: '20261203', tipo: 'DP',
    banco_cod: '341', banco_nome: 'Itaú', banco_agencia: '0298', banco_conta: '25776'
  };
  const Pg = { connectAndQuery: async (sql) => {
    if (/FROM tab_boleto_envio_lote_retorno r/.test(sql)) return [boleto];
    if (/SET disparado_em = NOW\(\)/.test(sql)) return [{ id: 1 }];
    return [];
  } };
  const Protheus = { connectAndQuery: async (sql) => {
    if (/FROM SA1010/.test(sql)) return [{ cod: 'C1', loja: '01', nome: 'Cliente 1', cgc: '', email: '', ddd, tel }];
    if (/FROM SE1010/.test(sql)) return [{ prefixo: 'PED', numero: '083451', parcela: '01', cliente: 'C1', loja: '01', emissao: '20261001', vencto_original: '20261203', juros_dia: 0, multa_pct: 2 }];
    return [];
  } };
  const telefones = [];
  const Suri = { normalizePhone, enviarTemplate: async ({ phone }) => { telefones.push(phone); return { ok: true }; } };
  const { handler } = require('../resources/financeiro/financeiro.boleto-disparar.js')({ services: { Pg, Protheus, Suri } });
  await new Promise((ok) => {
    const res = { status() { return this; }, json: ok };
    handler({ body: { ids: [1], canais: ['WHATSAPP'] }, user: [{ ID: 1 }] }, res);
  });
  return telefones;
}

test('disparo de boleto: DDD com zero à esquerda vira telefone válido', async () => {
  assert.deepEqual(await telefonesDoDisparo({ ddd: '017', tel: '99999-8888' }), ['5517999998888']);
});

test('disparo de boleto: DDD sem zero segue igual', async () => {
  assert.deepEqual(await telefonesDoDisparo({ ddd: '17', tel: '33221234' }), ['551733221234']);
});
