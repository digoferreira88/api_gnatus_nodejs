// Regras puras do pedido da loja Shopify (services/shopifyPedidoRegras.js): documento,
// pagamento estruturado do app, destino do pedido, itens, total, CEP e cadastro.
// Só dados fictícios. Rodar:  npm test

const test = require('node:test');
const assert = require('node:assert/strict');
const R = require('../services/shopifyPedidoRegras');

const parte = (o) => ({ formaId: 'pix', tipo: 'pix', origem: 'site', nome: 'PIX', parcelas: 1, valor: 100, juros: 0, integra: true, ...o });
const erpCom = (partes) => ({ v: 1, modo: partes.length > 1 ? 'partes' : 'unica', descontoPix: 0, partes });
const pixSite = erpCom([parte({})]);
const pixManual = erpCom([parte({ formaId: 'pix-manual', origem: 'manual' })]);
const boleto6x = erpCom([parte({ formaId: 'boleto', tipo: 'boleto', origem: 'manual', nome: 'Boleto a vencer', parcelas: 6 })]);
const naoIntegra = erpCom([parte({ formaId: 'manual:dinheiro', tipo: 'manual', origem: 'manual', nome: 'Dinheiro', integra: false })]);

const BASE = {
  loja: 'b2c', numero: 1050, corte: 1001, tags: [], cancelado: false, situacao: 'PAID',
  gateways: ['Getnet Pix'], pagamentoErp: pixSite, pagamentoGateway: null, clienteFaltando: false, impedimentos: []
};
function same(over, status, motivo) {
  const r = R.decidirDestino({ ...BASE, ...over });
  assert.equal(r.status, status);
  if (motivo !== undefined) assert.equal(r.motivo, motivo);
}

// ---------------------------------------------------------------- documento
test('documento: fiscal vem antes do cadastro e divergência é marcada', () => {
  const p = { localizedFields: { nodes: [{ key: 'TAX_CREDENTIAL_BR', value: '529.982.247-25' }] },
              customer: { cpf: { value: '11144477735' } } };
  const d = R.extrairDocumento(p);
  assert.equal(d.usado, '52998224725');
  assert.equal(d.divergem, true);
  assert.deepEqual(d.fontes.map((f) => f.origem), ['fiscal', 'cadastro']);
});

test('documento inválido não é usado', () => {
  const p = { localizedFields: { nodes: [{ key: 'TAX_CREDENTIAL_BR', value: '00000000000' }] },
              customer: { cpf: { value: '11144477735' } } };
  assert.equal(R.extrairDocumento(p).usado, '11144477735');
  assert.equal(R.extrairDocumento(p).divergem, false);
});

test('documento do checkout B2B vem primeiro e o da empresa é reserva', () => {
  const p = { customAttributes: [{ key: 'additional_cpf_cnpj', value: '11.222.333/0001-81' }],
              purchasingEntity: { location: { taxRegistrationId: '11222333000181' } } };
  const d = R.extrairDocumento(p);
  assert.equal(d.usado, '11222333000181');
  assert.equal(d.divergem, false);
  assert.deepEqual(d.fontes.map((f) => f.origem), ['checkout', 'empresa']);
});

test('sem documento nenhum', () => {
  assert.equal(R.extrairDocumento({}).usado, '');
});

// ---------------------------------------------------------------- _pagamento_erp
test('_pagamento_erp em partes vira reais', () => {
  const v = JSON.stringify({ v: 1, modo: 'partes', descontoPixCents: 0, partes: [
    { formaId: 'pix-manual', tipo: 'pix', origem: 'manual', nome: 'PIX', parcelas: 1, valorCents: 400000, jurosCents: 0, integra: true },
    { formaId: 'boleto', tipo: 'boleto', origem: 'manual', nome: 'Boleto a vencer', parcelas: 6, valorCents: 600000, jurosCents: 27000, integra: true }] });
  const r = R.lerPagamentoErp({ customAttributes: [{ key: '_pagamento_erp', value: v }] });
  assert.equal(r.v, 1);
  assert.equal(r.modo, 'partes');
  assert.deepEqual(r.partes.map((p) => [p.tipo, p.origem, p.parcelas, p.valor, p.juros, p.integra]),
    [['pix', 'manual', 1, 4000, 0, true], ['boleto', 'manual', 6, 6000, 270, true]]);
});

test('_pagamento_erp: desconto do Pix em reais', () => {
  const v = JSON.stringify({ v: 1, modo: 'unica', descontoPixCents: 48500, partes: [
    { formaId: 'pix-manual', tipo: 'pix', origem: 'manual', nome: 'PIX', parcelas: 1, valorCents: 951500, jurosCents: 0, integra: true }] });
  assert.equal(R.lerPagamentoErp({ customAttributes: [{ key: '_pagamento_erp', value: v }] }).descontoPix, 485);
});

test('_pagamento_erp ilegível ou de versão nova', () => {
  assert.deepEqual(R.lerPagamentoErp({ customAttributes: [{ key: '_pagamento_erp', value: '{x' }] }), { erro: '_pagamento_erp ilegível' });
  assert.deepEqual(R.lerPagamentoErp({ customAttributes: [{ key: '_pagamento_erp', value: '{"v":2}' }] }), { erro: 'formato de pagamento desconhecido (v=2)' });
  assert.equal(R.lerPagamentoErp({ customAttributes: [] }), null);
  assert.equal(R.lerPagamentoErp({}), null);
});

// ---------------------------------------------------------------- destino
test('abaixo do corte → ignorado', () => same({ numero: 1000 }, 'ignorado', 'anterior à integração'));
test('sem-integracao ganha de impedimento', () =>
  same({ tags: ['canal-varejo', 'sem-integracao'], impedimentos: ['x'] }, 'ignorado', 'venda só de registro (sem-integracao): o canal entrega e cobra'));
test('cancelado → ignorado', () => same({ cancelado: true }, 'ignorado', 'cancelado na loja'));
test('forma que não integra → ignorado', () => same({ pagamentoErp: naoIntegra }, 'ignorado', 'forma de pagamento que não integra com a Gnatus'));
test('sem corte não ignora por número', () => same({ corte: null, numero: 5 }, 'aprovado'));
test('gateway manual sem _pagamento_erp → bloqueado', () =>
  same({ pagamentoErp: null, gateways: ['manual'] }, 'bloqueado', 'pedido do app sem pagamento estruturado (_pagamento_erp)'));
test('gateway Manual com maiúscula também', () => same({ pagamentoErp: null, gateways: ['Manual'] }, 'bloqueado'));
test('_pagamento_erp ilegível → bloqueado', () => same({ pagamentoErp: { erro: '_pagamento_erp ilegível' } }, 'bloqueado', '_pagamento_erp ilegível'));
test('cliente novo da B2C com os dados completos segue o pagamento: o Protheus cadastra junto com o pedido', () => {
  same({ clienteFaltando: true, cadastroFaltando: [] }, 'aprovado', 'pagamento confirmado');
  same({ clienteFaltando: true, cadastroFaltando: [], pagamentoErp: pixManual }, 'aguardando_credito');
  same({ clienteFaltando: true, cadastroFaltando: [], situacao: 'PENDING' }, 'recebido');
});
test('cliente novo da B2C sem algum dado → aguardando_cadastro, dizendo o que falta', () =>
  same({ clienteFaltando: true, cadastroFaltando: ['bairro', 'genero', 'data_nascimento'] }, 'aguardando_cadastro',
    'cliente novo, falta para o cadastro: bairro, gênero, data de nascimento'));
test('cliente faltando na B2B → bloqueado', () =>
  same({ loja: 'b2b', clienteFaltando: true }, 'bloqueado', 'cliente não cadastrado no Protheus'));
test('cliente faltando + impedimento → bloqueado com os dois motivos', () =>
{
  same({ loja: 'b2b', clienteFaltando: true, impedimentos: ['SKU composto'] }, 'bloqueado', 'SKU composto | cliente não cadastrado no Protheus');
  same({ clienteFaltando: true, cadastroFaltando: ['bairro'], impedimentos: ['SKU composto'] }, 'bloqueado', 'SKU composto | cliente novo, falta para o cadastro: bairro');
  same({ clienteFaltando: true, cadastroFaltando: [], impedimentos: ['SKU composto'] }, 'bloqueado', 'SKU composto');
});
test('pix manual pago → aguardando_credito', () =>
  same({ pagamentoErp: pixManual }, 'aguardando_credito', 'pagamento manual: conferir o recebimento'));
test('boleto → aguardando_credito', () =>
  same({ pagamentoErp: boleto6x, situacao: 'PENDING' }, 'aguardando_credito', 'boleto/financiamento: análise de crédito'));
test('pix do site pago → aprovado; pendente, autorizado ou expirado → recebido', () => {
  same({}, 'aprovado');
  for (const situacao of ['PENDING', 'AUTHORIZED', 'EXPIRED']) same({ situacao }, 'recebido', 'aguardando a confirmação do pagamento');
});
test('checkout B2B boleto pelo gateway → aguardando_credito', () =>
  same({ loja: 'b2b', gateways: ['Boleto 3x'], situacao: 'PENDING', pagamentoErp: null, pagamentoGateway: { ok: true, exigeCredito: true } }, 'aguardando_credito'));
test('checkout B2B cartão pago → aprovado', () =>
  same({ loja: 'b2b', gateways: ['Credit Credit Getnet'], pagamentoErp: null, pagamentoGateway: { ok: true, exigeCredito: false } }, 'aprovado'));

// "Esperando pagamento" é só quem ainda vai pagar. Reembolsado, estornado ou pago em parte
// não volta a PAID sozinho: em "recebido" o pedido ficaria esquecido, sem alerta.
test('pix do site reembolsado, estornado ou pago em parte → bloqueado com a situação', () => {
  same({ situacao: 'REFUNDED' }, 'bloqueado', 'reembolsado na loja (REFUNDED)');
  same({ situacao: 'PARTIALLY_REFUNDED' }, 'bloqueado', 'reembolsado em parte na loja (PARTIALLY_REFUNDED)');
  same({ situacao: 'VOIDED' }, 'bloqueado', 'pagamento anulado na loja (VOIDED)');
  same({ situacao: 'PARTIALLY_PAID' }, 'bloqueado', 'pago só em parte na loja (PARTIALLY_PAID)');
  same({ situacao: '' }, 'bloqueado', 'situação do pagamento desconhecida na loja (vazia)');
});
test('reembolsado não vai para a análise de crédito nem para o cadastro', () => {
  same({ pagamentoErp: boleto6x, situacao: 'REFUNDED' }, 'bloqueado', 'reembolsado na loja (REFUNDED)');
  same({ pagamentoErp: pixManual, situacao: 'PARTIALLY_REFUNDED' }, 'bloqueado');
  same({ situacao: 'REFUNDED', clienteFaltando: true, cadastroFaltando: ['bairro'] }, 'bloqueado');
});
test('boleto pago em parte segue na análise de crédito', () =>
  same({ pagamentoErp: boleto6x, situacao: 'PARTIALLY_PAID' }, 'aguardando_credito'));

// D9: só a Getnet confirma pagamento sozinha. "Marcar como pago" no painel da Shopify
// também vira PAID, e aí quem confere o dinheiro é o Financeiro.
test('pix do site pago sem a Getnet confirmar → aguardando_credito', () => {
  const motivo = 'pagamento não confirmado pela Getnet: conferir o recebimento';
  same({ gateways: ['manual'] }, 'aguardando_credito', motivo);
  same({ gateways: ['Getnet Pix', 'manual'] }, 'aguardando_credito', motivo);
  same({ gateways: [] }, 'aguardando_credito', motivo);
  same({ loja: 'b2b', gateways: ['Getnet Pix', 'manual'], pagamentoErp: null, pagamentoGateway: { ok: true, exigeCredito: false } }, 'aguardando_credito', motivo);
});
test('origem que não é "site" nunca aprova sozinha', () =>
  same({ pagamentoErp: { ...pixSite, partes: [{ ...pixSite.partes[0], origem: '' }] } }, 'aguardando_credito', 'pagamento manual: conferir o recebimento'));

test('motivoIgnorar isolado', () => {
  assert.equal(R.motivoIgnorar({ numero: 1050, corte: 1001, tags: [], cancelado: false, pagamentoErp: null }), null);
  assert.equal(R.motivoIgnorar({ numero: 1050, corte: 1001, tags: ['sem-integracao'], cancelado: false, pagamentoErp: null }),
    'venda só de registro (sem-integracao): o canal entrega e cobra');
});

// ---------------------------------------------------------------- itens e total
test('itens: desconto do pedido rateado pela Shopify e linha sem SKU fora', () => {
  const r = R.itensDoPedido({ lineItems: { pageInfo: { hasNextPage: false }, nodes: [
    { sku: '008273', name: 'Chicote', quantity: 2, originalUnitPriceSet: { shopMoney: { amount: '100.00' } },
      discountAllocations: [{ allocatedAmountSet: { shopMoney: { amount: '10.00' } } }] },
    { sku: null, name: 'Juros do parcelamento', quantity: 1, originalUnitPriceSet: { shopMoney: { amount: '270.00' } }, discountAllocations: [] }] } });
  assert.deepEqual(r.itens, [{ produto: '008273', quantidade: 2, preco: 95, precoCheio: 100, descricao: 'Chicote' }]);
  assert.deepEqual(r.semSku, ['Juros do parcelamento']);
  assert.equal(r.soma, 190);
  assert.equal(r.unidades, 2);
  assert.equal(r.maisDe100, false);
});

test('itens: mais de 100 linhas é marcado', () => {
  assert.equal(R.itensDoPedido({ lineItems: { pageInfo: { hasNextPage: true }, nodes: [] } }).maisDe100, true);
});

test('total confere com folga de 1 centavo por unidade', () => {
  assert.equal(R.conferirTotal({ soma: 300.02, frete: 0, total: 300, unidades: 3 }), null);
  assert.equal(R.conferirTotal({ soma: 270, frete: 30, total: 300, unidades: 1 }), null);
  assert.equal(R.conferirTotal({ soma: 300.04, frete: 0, total: 300, unidades: 3 }),
    'itens + frete (R$ 300.04) não batem com o total do pedido (R$ 300.00)');
});

// ---------------------------------------------------------------- CEP
test('CEP compara só dígitos e ignora vazio', () => {
  assert.equal(R.cepDiverge('14780-000', '14780000'), false);
  assert.equal(R.cepDiverge('14780-000', '01310100'), true);
  assert.equal(R.cepDiverge('', '01310100'), false);
  assert.equal(R.cepDiverge('14780-000', ''), false);
});

// ---------------------------------------------------------------- documento da empresa
// O CPF gravado no cliente é o do contato: quem compra é a empresa.
test('compra de empresa não usa o CPF do contato', () => {
  const compra = (taxRegistrationId) => R.extrairDocumento({ customer: { cpf: { value: '52998224725' } },
    purchasingEntity: { company: { name: 'Clínica' }, location: { taxRegistrationId } } });
  assert.deepEqual([compra('11222333000181').usado, compra('11222333000181').divergem], ['11222333000181', false]);
  assert.equal(compra('').usado, '');
  assert.equal(compra('11222333000199').usado, '');
});

// ---------------------------------------------------------------- cadastro
test('cadastro de pessoa física com celular', () => {
  const p = { customer: { firstName: 'Ana', lastName: 'Teste', email: 'ana@exemplo.com', phone: '+5516999998888',
    cro: { value: '12345' }, croUf: { value: 'SP' }, genero: { value: 'F' }, nascimento: { value: '1990-05-17' }, bairro: { value: 'Centro' },
    defaultAddress: { address1: 'Rua X, 282', address2: 'Sala 2', city: 'Barretos', provinceCode: 'SP', zip: '14780-000' } } };
  const r = R.montarCadastro(p, '52998224725');
  assert.deepEqual(
    [r.cliente.pessoa, r.cliente.nome, r.cliente.ddd_celular, r.cliente.celular, r.cliente.cep, r.cliente.endereco, r.cliente.complemento, r.cliente.uf, r.cliente.cro],
    ['F', 'Ana Teste', '16', '999998888', '14780000', 'Rua X, 282', 'Sala 2', 'SP', '12345']);
  assert.equal(r.cliente.cgc, '52998224725');
  assert.equal(r.cliente.municipio, 'Barretos');
  assert.equal(r.cliente.email, 'ana@exemplo.com');
  assert.equal(r.cliente.cro_uf, 'SP');
  assert.deepEqual([r.cliente.genero, r.cliente.data_nascimento, r.cliente.bairro], ['F', '1990-05-17', 'Centro']);
  assert.deepEqual(r.faltando, []);
});

test('cadastro: o que falta é dito campo a campo, sem valor inventado', () => {
  const faltando = (over) => {
    const customer = { firstName: 'Ana', email: 'ana@exemplo.com', phone: '+5516999998888', genero: { value: 'F' }, nascimento: { value: '1990-05-17' }, bairro: { value: 'Centro' },
      defaultAddress: { address1: 'Rua X, 282', city: 'Barretos', provinceCode: 'SP', zip: '14780-000' }, ...over };
    return R.montarCadastro({ customer }, '52998224725').faltando;
  };
  assert.deepEqual(faltando({}), []);
  assert.deepEqual(faltando({ genero: null, nascimento: null, bairro: null }), ['bairro', 'genero', 'data_nascimento']);
  assert.deepEqual(faltando({ genero: { value: 'outro' } }), ['genero']);
  assert.deepEqual(faltando({ genero: { value: 'Feminino' } }), []);
  for (const value of ['17/05/1990', '2090-01-01', '1990-02-31', '1850-01-01']) assert.deepEqual(faltando({ nascimento: { value } }), ['data_nascimento'], value);
  assert.deepEqual(faltando({ email: '', phone: null }), ['email', 'telefone']);
  assert.deepEqual(faltando({ defaultAddress: null }), ['cep', 'endereco', 'municipio', 'uf']);
});

// Sem nome e sobrenome, o displayName da Shopify traz o e-mail: iria para a SA1 e para a nota.
test('cadastro: cliente sem nome na loja fica com o nome faltando', () => {
  const r = R.montarCadastro({ customer: { displayName: 'ana@exemplo.com', email: 'ana@exemplo.com' } }, '52998224725');
  assert.equal(r.cliente.nome, '');
  assert.ok(r.faltando.includes('nome'));
});

test('cadastro: telefone com zero ou código do país na frente, e o que não é telefone', () => {
  const fone = (phone) => { const { cliente: c } = R.montarCadastro({ customer: { phone } }, '52998224725'); return [c.ddd, c.telefone, c.ddd_celular, c.celular]; };
  assert.deepEqual(fone('016 99999-8888'), ['', '', '16', '999998888']);
  assert.deepEqual(fone('+55 (016) 99999-8888'), ['', '', '16', '999998888']);
  assert.deepEqual(fone('(55) 99999-8888'), ['', '', '55', '999998888']);
  assert.deepEqual(fone('016 3333-4444'), ['16', '33334444', '', '']);
  assert.deepEqual(fone('015 16 99999-8888'), ['', '', '', '']);             // com operadora: não adivinha
});

test('cadastro de empresa com telefone fixo e dados do local', () => {
  const p = {
    customer: { displayName: 'Comprador', email: 'compras@exemplo.com' },
    purchasingEntity: {
      company: { name: 'Clínica Exemplo Ltda', nomeFantasia: { value: 'Clínica Exemplo' }, abertura: { value: '2015-03-02' } },
      location: { taxRegistrationId: '11222333000181', ie: { value: '123456789' }, suframa: { value: '' }, bairro: { value: 'Centro' },
        billingAddress: { address1: 'Av. Y, 10', address2: '', city: 'São Paulo', zoneCode: 'SP', zip: '01310-100', phone: '+551133334444' } }
    }
  };
  const r = R.montarCadastro(p, '11222333000181');
  assert.deepEqual(
    [r.cliente.pessoa, r.cliente.nome, r.cliente.nome_reduzido, r.cliente.ie, r.cliente.bairro, r.cliente.ddd, r.cliente.telefone, r.cliente.cep, r.cliente.uf, r.cliente.email],
    ['J', 'Clínica Exemplo Ltda', 'Clínica Exemplo', '123456789', 'Centro', '11', '33334444', '01310100', 'SP', 'compras@exemplo.com']);
  assert.deepEqual([r.cliente.genero, r.cliente.data_nascimento], ['E', '2015-03-02']);
  assert.deepEqual(r.faltando, []);
});
