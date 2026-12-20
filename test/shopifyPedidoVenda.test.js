// Envio do pedido da loja B2C pelo REST PedidoVenda/incluir do Protheus
// (services/shopifyPedidoVenda.js): corpo, faixa de id, validação e leitura da resposta.
// O HTTP e o Protheus são dublados. Rodar:  npm test

const test = require('node:test');
const assert = require('node:assert/strict');
const V = require('../services/shopifyPedidoVenda');
const Rest = require('../services/protheusPedidoVenda');
const { FAIXA_CIOSP } = require('../services/ciospProtheusEnvio');
const { OFFSET, TETO_NUMERO } = require('../services/protheusPedidoStaging');

const payload = (over = {}) => ({
  loja: 'b2c', orderNumber: 1050, cnpj: '52998224725', clienteErp: '', clienteLoja: '', condPag: '001', formaPag: '2', frete: 20,
  tipoGnatus: 'DIG', vendedor: '000091', transportadora: '000001',
  itens: [{ produto: '008273', quantidade: 1, preco: 100, tes: '531' }, { produto: '010050', quantidade: 2, preco: 50.5, tes: '530' }],
  cliente: { cgc: '52998224725', pessoa: 'F', nome: 'José da Silva Conceição Teste', nome_reduzido: 'José da Silva Conceição Teste',
    genero: 'M', data_nascimento: '1990-05-17', email: 'jose@exemplo.com', ddd: '', telefone: '', ddd_celular: '16', celular: '999998888',
    cep: '14780000', endereco: 'Rua São João, 282', complemento: 'Sala 2', bairro: 'Centro', cod_mun: '05500', municipio: 'Barretos', uf: 'SP',
    ie: '', suframa: '', cro: '12345', cro_uf: 'SP' },
  ...over
});
// SC5 e SC6 falsos: `pedidos` = { id_externo: [numero, documento, soma dos itens] }.
const protheus = (pedidos = {}) => ({ connectAndQuery: async (sql, p) => {
  if (/C5_IDPORTA = @id/.test(sql)) return pedidos[p.id] ? [{ num: pedidos[p.id][0] }] : [];
  if (/C5_NUM = @numero/.test(sql)) return Object.values(pedidos).filter(([num]) => num === p.numero).map(([, cgc]) => ({ cgc }));
  // Sem NOLOCK: item de uma transação ainda aberta não conta como gravado.
  if (/SC6010 WITH \(READPAST\)/.test(sql)) return Object.values(pedidos).filter(([num]) => num === p.numero).map(([, , total]) => ({ total: total ?? null }));
  throw new Error('SQL inesperado: ' + sql);
} });
function responder(t, resposta) {
  const corpos = [];
  t.mock.method(Rest, 'incluirPedido', async (corpo) => { corpos.push(corpo); return { http: 0, corpo: null, erro: null, ...resposta }; });
  return corpos;
}
const criado = { http: 200, corpo: { status: 'CRIADO', simulado: false, pedido: '98765', cliente: { codigo: '015432', loja: '01', criado: true }, total: 201, inconsistencias: [] } };

// ---------------------------------------------------------------- faixa
// O Protheus trata id repetido como "já feito": faixas que se cruzam pulam pedido em silêncio.
test('a faixa da B2C não encosta na da B2B nem na do CIOSP', () => {
  assert.equal(V.idExterno(1050), 801050);
  assert.ok(OFFSET.b2b + TETO_NUMERO <= FAIXA_CIOSP);
  assert.equal(OFFSET.b2c, undefined);
  assert.ok(V.FAIXA >= FAIXA_CIOSP + 100000);
  assert.match(V.validar(payload({ orderNumber: 100000 }))[0], /fora da faixa da loja/);
});

// TES vazia o Protheus preencheria sozinho, com o padrão do produto.
test('não envia item sem TES nem pedido sem condição ou forma de pagamento', async (t) => {
  const corpos = responder(t, criado);
  const sem = (over) => V.enviar({ Protheus: protheus() }, payload(over), {});
  await assert.rejects(sem({ itens: [{ produto: '008273', quantidade: 1, preco: 100, tes: '' }] }), /item 1: sem TES/);
  await assert.rejects(sem({ condPag: '' }), /sem condição ou forma de pagamento/);
  assert.equal(corpos.length, 0);
});

// ---------------------------------------------------------------- corpo
test('corpo do pedido no contrato do PedidoVenda/incluir', () => {
  const c = V.montarCorpo(payload(), { simular: true });
  assert.deepEqual([c.filial, c.simular, c.id_externo, c.origem, c.usuario], ['01', true, 801050, 'SHOPIFY_B2C', 'intranet']);
  assert.deepEqual(c.pedido, {
    tipo_gnatus: 'DIG', vendedor: '000091', condicao: '001', forma_pagto: '2', cartao_autenticacao: '', transportadora: '000001',
    tipo_frete: 'C', frete: 20, despesa: 0, fat_parcial: 'N', mensagem_nota: 'Loja B2C - pedido 1050',
    itens: [
      { item: '01', produto: '008273', quantidade: 1, preco: 100, tes: '531' },
      { item: '02', produto: '010050', quantidade: 2, preco: 50.5, tes: '530' }] });
});

test('cliente novo: nome sem acento, nome reduzido em 20 letras e telefone suprido pelo celular', () => {
  const { cliente } = V.montarCorpo(payload(), { simular: false });
  assert.deepEqual([cliente.codigo, cliente.loja, cliente.nome, cliente.nome_reduzido], ['', '', 'JOSE DA SILVA CONCEICAO TESTE', 'JOSE DA SILVA']);
  assert.deepEqual([cliente.ddd, cliente.telefone, cliente.ddd_celular, cliente.celular], ['16', '999998888', '16', '999998888']);
  assert.deepEqual([cliente.endereco, cliente.cod_mun, cliente.genero, cliente.data_nascimento, cliente.cro, cliente.cro_uf],
    ['RUA SAO JOAO, 282', '05500', 'M', '1990-05-17', '12345', 'SP']);
});

test('cliente que já existe vai com código e loja', () => {
  const { cliente } = V.montarCorpo(payload({ clienteErp: '012345', clienteLoja: '02' }), { simular: false });
  assert.deepEqual([cliente.cgc, cliente.codigo, cliente.loja], ['52998224725', '012345', '02']);
});

// ---------------------------------------------------------------- validação
test('o que falta definir da loja para o pedido, dizendo o quê', () => {
  assert.deepEqual(V.validar(payload()), []);
  assert.deepEqual(V.validar(payload({ tipoGnatus: '', vendedor: '', transportadora: '' })),
    ['falta definir para a loja B2C: tipo do pedido, vendedor, transportadora (SHOPIFY_B2C_TIPO_GNATUS, SHOPIFY_B2C_VENDEDOR, SHOPIFY_B2C_TRANSPORTADORA no .env)']);
});

test('a condição 000 é recusada: o Protheus daria mais 5% de desconto', () =>
  assert.match(V.validar(payload({ condPag: '000' }))[0], /condição 000 dá 5% de desconto no Protheus/));

test('o tipo de pessoa precisa bater com o documento', () => {
  const cliente = { ...payload().cliente };
  const erros = (over) => V.validar(payload(over));
  assert.deepEqual(erros({ cliente: { ...cliente, pessoa: 'J' } }), ['compra de empresa com CPF: falta o CNPJ dela na loja']);
  assert.deepEqual(erros({ cliente: { ...cliente, pessoa: 'J' }, clienteErp: '012345' }), ['compra de empresa com CPF: falta o CNPJ dela na loja']);
  assert.deepEqual(erros({ cnpj: '11222333000181' }), ['CNPJ de cliente novo sem empresa cadastrada na loja']);
  assert.deepEqual(erros({ cnpj: '11222333000181', clienteErp: '012345' }), []);
  assert.deepEqual(erros({ cnpj: '11222333000181', cliente: { ...cliente, pessoa: 'J' } }), []);
  const { cliente: c } = V.montarCorpo(payload({ cnpj: '11222333000181', clienteErp: '012345' }));
  assert.deepEqual([c.pessoa, c.genero], ['J', 'E']);
});

// Texto maior que o campo da SA1: melhor parar aqui, à vista, do que ser recusado a cada hora.
test('texto do cliente novo que não cabe no cadastro do Protheus', () => {
  const com = (over, resto) => V.validar(payload({ cliente: { ...payload().cliente, ...over }, ...resto }));
  assert.deepEqual(com({ nome: 'A'.repeat(61), endereco: 'B'.repeat(81) }),
    ['nome do cliente passa de 60 caracteres', 'endereço do cliente passa de 80 caracteres']);
  assert.deepEqual(com({ nome: 'A'.repeat(60) }), []);
  assert.deepEqual(com({ nome: 'A'.repeat(61) }, { clienteErp: '012345' }), []);
});

test('documento, itens e quantidade inteira', () => {
  assert.match(V.validar(payload({ cnpj: '00000000000' }))[0], /inválido/);
  assert.match(V.validar(payload({ itens: [] }))[0], /sem itens/);
  const item = (over) => V.validar(payload({ itens: [{ produto: '008273', quantidade: 1, preco: 100, tes: '531', ...over }] }))[0];
  assert.match(item({ quantidade: 1.5 }), /item 1: quantidade inválida/);
  assert.match(item({ preco: 0 }), /item 1: preço inválido/);
  assert.match(item({ produto: '16000002566-008273' }), /passa de 15 caracteres/);
  assert.match(V.validar(payload({ itens: Array.from({ length: 100 }, () => ({ produto: '008273', quantidade: 1, preco: 1, tes: '531' })) }))[0], /mais de 99 itens/);
});

test('pedido inválido não chega ao Protheus', async (t) => {
  const corpos = responder(t, criado);
  await assert.rejects(V.enviar({ Protheus: protheus() }, payload({ vendedor: '' })), /falta definir para a loja B2C: vendedor/);
  assert.equal(corpos.length, 0);
});

// ---------------------------------------------------------------- resposta
test('criado: devolve o número com seis dígitos e o cliente', async (t) => {
  responder(t, criado);
  const r = await V.enviar({ Protheus: protheus({ 801050: ['098765', '529.982.247-25'] }) }, payload());
  assert.deepEqual([r.resultado, r.pedido, r.cliente.codigo, r.cliente.criado, r.semServico], ['criado', '098765', '015432', true, false]);
});

test('já existia, mas é de outro documento: não adota o número', async (t) => {
  responder(t, { http: 200, corpo: { status: 'JA_EXISTIA', simulado: false, pedido: '098765' } });
  const r = await V.enviar({ Protheus: protheus({ 801050: ['098765', '11144477735'] }) }, payload());
  assert.equal(r.resultado, 'recusado');
  assert.match(r.mensagem, /pedido 098765 do Protheus é de outro CPF\/CNPJ/);
});

test('recusado traz as inconsistências do Protheus, não só a primeira', async (t) => {
  responder(t, { http: 422, corpo: { status: 'REJEITADO', inconsistencias: [
    { etapa: 'cliente', campo: 'A1_DTNASC', mensagem: 'data obrigatória' }, { etapa: 'pedido', item: '02', campo: 'C6_TES', mensagem: 'TES bloqueada' }] } });
  const r = await V.enviar({ Protheus: protheus() }, payload());
  assert.deepEqual([r.resultado, r.semServico], ['recusado', false]);
  assert.equal(r.mensagem, 'A1_DTNASC: data obrigatória; item 02 C6_TES: TES bloqueada');
});

test('sem serviço: serviço não publicado, sem licença, fora do ar ou demorou demais', async (t) => {
  const ler = async (resposta) => { responder(t, resposta); return V.enviar({ Protheus: protheus() }, payload()); };
  const naoPublicado = await ler({ http: 404 });
  assert.deepEqual([naoPublicado.resultado, naoPublicado.semServico, naoPublicado.mensagem],
    ['recusado', true, 'o serviço PedidoVenda/incluir não existe no Protheus configurado (404)']);
  assert.deepEqual([(await ler({ http: 503 })).resultado, (await ler({ http: 503 })).semServico], ['sem_licenca', true]);
  assert.deepEqual([(await ler({ erro: 'TIMEOUT' })).resultado, (await ler({ erro: 'TIMEOUT' })).semServico], ['incerto', true]);
  assert.deepEqual([(await ler({ http: 500 })).resultado, (await ler({ http: 500 })).semServico], ['incerto', true]);
  const gravando = await ler({ http: 409, corpo: { status: 'EM_ANDAMENTO' } });
  assert.deepEqual([gravando.resultado, gravando.semServico, gravando.causa], ['incerto', false, 'resposta inesperada do Protheus (HTTP 409)']);
  const causa = async (corpo) => (await ler({ http: 500, corpo })).causa;
  assert.equal(await causa({ message: 'Internal Server Error' }), 'resposta inesperada do Protheus (HTTP 500: Internal Server Error)');
  assert.equal(await causa({ inconsistencias: [{ campo: 'C6_TES', mensagem: 'x' }] }), 'resposta inesperada do Protheus (HTTP 500: C6_TES: x)');
  assert.equal((await ler({ erro: 'TIMEOUT' })).causa, 'sem resposta do Protheus');
});

test('simulação: manda simular=true e não confere número', async (t) => {
  const corpos = responder(t, { http: 200, corpo: { status: 'CRIADO', simulado: true, total: 201 } });
  const r = await V.enviar({ Protheus: { connectAndQuery: async () => { throw new Error('não devia consultar'); } } }, payload(), { simular: true });
  assert.equal(corpos[0].simular, true);
  assert.deepEqual([r.resultado, r.pedido, r.total], ['criado', null, 201]);
});

// ---------------------------------------------------------------- procurar no SC5
test('procurar: acha o pedido pelo id, recusa o de outro documento e não confunde falha com ausência', async () => {
  const achado = { Protheus: protheus({ 801050: ['098765', '52998224725', 201] }) };
  assert.deepEqual(await V.procurar(achado, 1050, '52998224725'), { pedido: '098765', total: 201 });
  await assert.rejects(V.procurar({ Protheus: protheus({ 801050: ['098765', '52998224725'] }) }, 1050, '52998224725'), /pedido 098765 .*ainda sem itens/);
  assert.equal(await V.procurar({ Protheus: protheus() }, 1050, '52998224725'), null);
  await assert.rejects(V.procurar(achado, 1050, '11144477735'), /pedido 098765 do Protheus é de outro CPF\/CNPJ/);
  await assert.rejects(V.procurar({ Protheus: { connectAndQuery: async () => { throw new Error('rede'); } } }, 1050, '52998224725'),
    /não deu para conferir no Protheus se o pedido já existe/);
});
