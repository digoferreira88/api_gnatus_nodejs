// Teste do boleto do banco 310 (Vortx DTVM / Grafeno, cobranca em garantia da
// DelMonte). Uso: node scripts/test-boleto-310.js
//
// Base real:
//   - exemplo do manual da Vortx ("Banco 310 - V1.1", p. 20-24), repassado pelo
//     Diego em 24/11/2026: 31090.01903 00000.026005 00000.572156 1 39330000283743;
//   - SE1/SA6/SEE de producao lidos em 24/11/2026: SA6 recno 171 "DEL MONTE",
//     ag 0001 (DV vazio no SA6; 0001-9 no manual), conta 11974615-4, SEE 102
//     carteira 021; titulos de teste do borderô 001523 com E1_NUMBCO de 11 digitos
//     e E1_OCORREN vazio (o 310 nao tem retorno);
//   - nosso numero formatado citado pelo Diego (COBR001 R44): 00010008878-9.
//
// Cobre: campo livre e linha digitavel, DV do nosso numero, trava quando a
// conta nao e' a cadastrada (nunca adivinhar DV), dados efetivos do boleto
// (nao e' cessao), ficha do PDF, planejamento da confirmacao por borderô e o
// endpoint POST /financeiro/boleto-310-confirmar com Protheus/Postgres simulados.

const path = require('path'); const assert = require('assert');
const root = path.join(__dirname, '..');
const R = (p) => require(path.join(root, p));

const L = R('services/linhaDigitavel.js');
const ProtheusBoleto = R('services/protheusBoleto.js');
const PortadorCessao = R('services/portadorCessao.js');
const BoletoPdf = R('services/boletoPdf.js');
const BoletoVortx = R('services/boletoVortx.js');

(async () => {
  // ---- 1) Exemplo do manual: campo livre = ag+DV(4) + conta+DV(10) + NN(11) ----
  const vencManual = new Date(Date.UTC(2025, 1, 22) + (3933 - 1000) * 86400000);   // fator 3933
  const ex = L.calcular({ banco: '310', agencia: '0001', agenciaDv: '9', conta: '26', contaDv: '0',
    nossoNumero: '00000057215', valor: 2837.43, vencimento: vencManual });
  assert.strictEqual(ex.linhaDigitavel, '31090.01903 00000.026005 00000.572156 1 39330000283743');
  assert.strictEqual(ex.codigoBarras.slice(19), '0019' + '0000000260' + '00000057215');

  // 🔴 Boleto EMITIDO PELA VORTX (18/12/2026, PED/098595/03, NN 00010008966-1,
  // venc. 11/01/2027 = E1_VENCREA, R$ 2.990,01): agencia "0001" SEM digito.
  const real = L.calcular({ banco: '310', agencia: '0001', conta: '11974615', contaDv: '4',
    nossoNumero: '00010008966', valor: 2990.01, vencimento: '20270111' });
  assert.strictEqual(real.linhaDigitavel, '31090.00103 11974.615400 00100.089663 1 16880000299001');
  assert.strictEqual(L.formatarNossoNumero('310', '00010008966'), '00010008966-1');

  // Sem o digito da conta a linha sairia com campo livre errado e sem reclamar: recusa.
  assert.throws(() => L.calcular({ banco: '310', agencia: '0001', conta: '11974615', nossoNumero: '00010008878',
    valor: 10, vencimento: '20270512' }), /digito/i);

  // ---- 2) DV do nosso numero (mod 11 base 7 sobre "21" + NN, resto 0/1 -> 0) ----
  assert.strictEqual(L.formatarNossoNumero('310', '00010008878'), '00010008878-9');   // o do handoff
  assert.strictEqual(L.formatarNossoNumero('310', '10008879'), '00010008879-7');
  assert.strictEqual(L.dvNossoNumeroVortx('00010008877'), '0');                       // resto 1 -> 0, sem "P"
  assert.strictEqual(L.dvNossoNumeroVortx('00010008880'), '0');

  // ---- 3) ProtheusBoleto resolve os digitos da conta cadastrada (SA6 171) ----
  const lin = await ProtheusBoleto.linhaDigitavel({ banco: '310', agencia: '0001', conta: '11974615',
    nossoNumero: '00010008878', valor: 5086.63, vencimento: '20270512' });
  assert.ok(lin.ok, JSON.stringify(lin.body));
  assert.strictEqual(lin.body.linha_digitavel.slice(0, 38), '31090.00103 11974.615400 00100.088780 ');
  assert.strictEqual(lin.body.carteira, '021');
  assert.strictEqual(lin.body.codigo_barras.slice(19, 23), '0001');
  assert.strictEqual(lin.body.codigo_barras.slice(23, 33), '0119746154');

  // Conta que nao e' a cadastrada: nao calcula (o DV seria chute).
  const outra = await ProtheusBoleto.linhaDigitavel({ banco: '310', agencia: '0001', conta: '99999999',
    nossoNumero: '00010008878', valor: 5086.63, vencimento: '20270512' });
  assert.strictEqual(outra.ok, false);
  assert.strictEqual(outra.body.codigo_erro, 'CONTA_310_DESCONHECIDA');

  // ---- 4) Dados efetivos do boleto: banco proprio, nao cessao ----
  assert.strictEqual(PortadorCessao.ehCessao('310'), false);          // sincronizar leva o NN da SE1
  const bko = PortadorCessao.dadosBoleto({ banco: '310', agencia: '0001', conta: '11974615' });
  assert.strictEqual(bko.cessao, false);
  assert.strictEqual(bko.banco, '310');
  assert.strictEqual(bko.carteira, '021');
  assert.strictEqual(bko.pdf.agenciaImpressa, '1');                   // a Vortx imprime "1 / 11974615-4"
  assert.strictEqual(bko.pdf.codigoBeneficiario, '11974615-4');
  // Itau/Santander continuam sem layout proprio.
  assert.strictEqual(PortadorCessao.dadosBoleto({ banco: '341', agencia: '0298', conta: '25776' }).pdf, undefined);

  // ---- 5) Ficha do PDF ----
  assert.strictEqual(BoletoPdf.BANCOS['310'].codigo, '310-7');
  const BENEF = { nome: 'GNATUS PRODUTOS MEDICOS E ODONTOLOGICOS LTDA - EPP', cnpj: '09609356000100', endereco: 'AV DOS MACONS, 405' };
  const r = { prefixo: '1', numero: '089853', parcela: '05', valor: 5086.63, nosso_numero: '00010008878' };
  const op = BoletoPdf.opcoesPdfBoleto({ bko, r, pagador: { nome: 'CLIENTE TESTE' },
    se1: { emissao: '20260716', jurosDia: 0, multaPct: 0 }, venctoCalc: '20270512', lin, beneficiarioGnatus: BENEF });
  assert.strictEqual(op.banco, '310');
  // Beneficiario = fundo e sacador = Gnatus, como a Vortx emite (decisao 18/12).
  assert.strictEqual(op.beneficiario.nome, 'DEL MONTE FUNDO DE INVESTIMENTO EM DIREITOS CREDITORIOS MULTISEGMENTOS');
  assert.strictEqual(op.beneficiario.cnpj, '14605855000150');
  assert.strictEqual(op.beneficiario.endereco, '');                   // o endereco da Gnatus nao pode sair no fundo
  assert.strictEqual(op.beneficiarioFinal.cnpj, '09609356000100');
  assert.strictEqual(op.labelBeneficiarioFinal, 'Sacador/Avalista');
  // Itau/Santander continuam com a Gnatus como beneficiaria e sem sacador.
  const opItau = BoletoPdf.opcoesPdfBoleto({ bko: PortadorCessao.dadosBoleto({ banco: '341', agencia: '0298', conta: '25776' }),
    r, pagador: { nome: 'X' }, se1: {}, venctoCalc: '20270512', lin, beneficiarioGnatus: BENEF });
  assert.strictEqual(opItau.beneficiario.nome, BENEF.nome);
  assert.strictEqual(opItau.beneficiarioFinal, null);
  assert.strictEqual(op.nossoNumero, '00010008878-9');
  assert.strictEqual(op.agencia, '1');
  assert.strictEqual(op.codigoBeneficiario, '11974615-4');
  assert.strictEqual(op.carteira, '21');
  assert.strictEqual(op.linhaDigitavel, lin.body.linha_digitavel);
  const pdf = await BoletoPdf.gerarBoletoPdf(op);
  assert.ok(Buffer.isBuffer(pdf) && pdf.slice(0, 4).toString() === '%PDF');

  // ---- 5.1) Os 6 titulos dos borderôs 001523 e 001524 (handoff do Diego,
  // 25/11/2026 15:31), pelo vencimento REGISTRADO (E1_VENCREA). O R44 dava
  // "31090.01903" (agencia 0019); corrigido para "0001" pelo boleto real da
  // Vortx de 18/12 — os campos 2, 3 e 5 sao os mesmos do R44, mudam o 1 e o DV.
  const GABARITO = [
    ['00010008877', 5557.01, '20270709', '31090.00103 11974.615400 00100.088772 5 18670000555701'],
    ['00010008878', 5086.63, '20270512', '31090.00103 11974.615400 00100.088780 1 18090000508663'],
    ['00010008879', 2535.76, '20271227', '31090.00103 11974.615400 00100.088798 1 20380000253576'],   // VENCTO 25/12
    ['00010008880', 4083.35, '20270520', '31090.00103 11974.615400 00100.088806 1 18170000408335'],
    ['00010008881', 3500.00, '20270111', '31090.00103 11974.615400 00100.088814 7 16880000350000'],   // VENCTO 10/01
    ['00010008882', 2425.00, '20270105', '31090.00103 11974.615400 00100.088822 2 16820000242500']
  ];
  for (const [nn, valor, venc, linha] of GABARITO) {
    const g = await ProtheusBoleto.linhaDigitavel({ banco: '310', agencia: '0001', conta: '11974615', nossoNumero: nn, valor, vencimento: venc });
    assert.strictEqual(g.body.linha_digitavel, linha, `linha do NN ${nn}`);
  }

  // ---- 5.2) Vencimento do boleto = o registrado (VENCREA), nao o E1_VENCTO ----
  const BoletoDocumento = R('services/boletoDocumento.js');
  assert.strictEqual(BoletoVortx.vencimentoRegistrado({ vencimento: '20270111', vencto: '20270110' }), '20270111');
  assert.strictEqual(BoletoVortx.vencimentoRegistrado({ vencimento: '', vencto: '20270110' }), '20270110');   // VENCREA vazio
  assert.strictEqual(BoletoDocumento.vencimentoDoBoleto({ vencimento_banco: '20270111', vencimento: '20270111' }, { venctoOriginal: '20270110' }), '20270111');

  // 310 sem vencimento_banco (entrou pelo adotar-SE1, lote 74): VENCREA, nao VENCTO.
  // Os outros bancos continuam pelo E1_VENCTO.
  const semBanco = { vencimento_banco: null, vencimento: '20270531' };
  assert.strictEqual(BoletoDocumento.vencimentoDoBoleto({ ...semBanco, banco_cod: '310' }, { venctoOriginal: '20270530' }), '20270531');
  assert.strictEqual(BoletoDocumento.vencimentoDoBoleto({ ...semBanco, banco_cod: '341' }, { venctoOriginal: '20270530' }), '20270530');

  // ---- 5.2.1) Portal do cliente: a linha publicada segue a mesma regra do PDF ----
  const tPortal = (o) => ({ prefixo: 'PED', numero: '092457', parcela: '02', tipo: 'DP', cliente_cod: '169971', cliente_loja: '01',
    cliente_nome: 'X', cliente_doc: '00000000191', email: '', ddd: '', dddcel: '', tel: '', emissao: '20261101',
    vencimento: '20270531', vencto_original: '20270530', valor: 1402.52, saldo: 1402.52, baixa: '', valor_pago: 0, atraso: -100, ...o });
  const bPortal = (o) => ({ prefixo: 'PED', numero: '092457', parcela: '02', cliente_cod: '169971', cliente_loja: '01',
    nosso_numero: '00010009986', status_banco: 'REGISTRADO', vencimento_banco: null, banco_cod: '310', banco_agencia: '0001', banco_conta: '11974615', ...o });
  const espelho = await R('services/portalEspelho.js').montar({ services: {
    Protheus: { connectAndQuery: async () => [tPortal({}), tPortal({ numero: '092458' })] },
    Pg: { connectAndQuery: async (sql) => { assert.ok(/r\.vencimento_banco/.test(sql)); return [bPortal({}),
      bPortal({ numero: '092458', banco_cod: '341', banco_agencia: '0298', banco_conta: '25776', nosso_numero: '08345215' })]; } } } });
  const fator = (it) => it.codigo_barras.slice(5, 9);
  assert.strictEqual(fator(espelho.itens[0]), '1828');                // 310: 31/05/2027
  assert.strictEqual(fator(espelho.itens[1]), '1827');                // Itau: 30/05/2027, como sempre foi

  // ---- 5.3) Multa e mora da remessa na ficha (001524: 3.500,00 e 2.425,00) ----
  assert.deepStrictEqual(bko.regrasCobranca, { estilo: 'vortx', multaPct: 2, jurosMesPct: 2.03 });
  const instr = (valor) => BoletoPdf.opcoesPdfBoleto({ bko, r: { ...r, valor }, pagador: { nome: 'X' },
    se1: { jurosDia: 0, multaPct: 0 }, venctoCalc: '20270111', lin, beneficiarioGnatus: BENEF }).instrucoes;
  assert.deepStrictEqual(instr(3500), ['APÓS O VENCIMENTO, COBRAR MULTA DE 2% (R$ 70,00)', 'JUROS DE MORA DE R$ 2,37 POR DIA DE ATRASO']);
  assert.deepStrictEqual(instr(2425), ['APÓS O VENCIMENTO, COBRAR MULTA DE 2% (R$ 48,50)', 'JUROS DE MORA DE R$ 1,64 POR DIA DE ATRASO']);

  // ---- 6) Planejamento da confirmacao por borderô ----
  const se = (o) => ({ prefixo: 'PED', numero: '098700', parcela: '01', tipo: 'DP', cliente_cod: '170000', cliente_loja: '01',
    numbco: '00010008890', portador: '310', agencia: '0001', conta: '11974615', bordero: '001524',
    valor: 100, saldo: 100, status: 'A', vencimento: '20270101', ...o });
  const plano = BoletoVortx.planejarConfirmacao({
    bordero: '001524',
    titulos: [
      se({ numero: '098701' }),                                         // ok
      se({ numero: '098702', status: 'B', saldo: 0 }),                  // baixado
      se({ numero: '098703', numbco: '' }),                             // sem nosso numero
      se({ numero: '098704', conta: '22222222' }),                      // outra conta
      se({ numero: '098705' }),                                         // ja num lote 310
      se({ numero: '098706' }),                                         // REGISTRADO num lote Itau
      se({ numero: '098707' })                                          // lote Santander ja TRANSFERIDO -> pode
    ],
    emLotes: {
      'PED|098705|01|170000|01': [{ id_lote: 10, banco_cod: '310', status_banco: 'REGISTRADO' }],
      'PED|098706|01|170000|01': [{ id_lote: 11, banco_cod: '341', status_banco: 'REGISTRADO' }],
      'PED|098707|01|170000|01': [{ id_lote: 12, banco_cod: '033', status_banco: 'TRANSFERIDO' }]
    }
  });
  assert.deepStrictEqual(plano.a_confirmar.map((t) => t.numero), ['098701', '098707']);
  assert.deepStrictEqual(plano.ja_confirmados.map((t) => t.titulo), ['PED/098705/01']);
  assert.deepStrictEqual(plano.ignorados.map((t) => `${t.titulo}:${t.motivo}`), [
    'PED/098702/01:TITULO_BAIXADO', 'PED/098703/01:SEM_NOSSO_NUMERO',
    'PED/098704/01:CONTA_DIVERGENTE', 'PED/098706/01:EM_LOTE_OUTRO_BANCO'
  ]);
  // Borderô de teste: nada vira disparavel, nem com confirmacao.
  const teste = BoletoVortx.planejarConfirmacao({ bordero: '001523', titulos: [se({ bordero: '001523' })], emLotes: {} });
  assert.strictEqual(teste.a_confirmar.length, 0);
  assert.strictEqual(teste.bordero_teste, true);

  // ---- 7) Endpoint com Protheus/Postgres simulados ----
  const SE1_001524 = [se({ numero: '098801', numbco: '00010008891', valor: 2500, saldo: 2500, vencimento: '20270111', vencto: '20270110' }),
                      se({ numero: '098802', numbco: '00010008892', valor: 3425, saldo: 3425 })];
  const pgLog = [];
  const Pg = { connectAndQuery: async (sql, p) => {
    pgLog.push({ sql, p });
    if (/INSERT INTO tab_boleto_envio_lote\s*\(/.test(sql)) return [{ id: 900 }];
    return [];
  } };
  const Protheus = { connectAndQuery: async (sql) => (/FROM SE1010/.test(sql) ? SE1_001524 : []) };
  const app = { services: { Pg, Protheus } };
  const handler = R('resources/financeiro/financeiro.boleto-310-confirmar.js')(app).handler;
  const chamar = (body) => new Promise((ok) => {
    const res = { statusCode: 200, status(c) { this.statusCode = c; return this; }, json(b) { ok({ code: this.statusCode, body: b }); } };
    handler({ body, user: [{ ID: 1, NOME: 'teste' }] }, res);
  });

  assert.strictEqual((await chamar({ bordero: 'abc' })).code, 400);

  const sim = await chamar({ bordero: '1524' });                         // simular e' o default
  assert.strictEqual(sim.code, 200, JSON.stringify(sim.body));
  assert.strictEqual(sim.body.simular, true);
  assert.strictEqual(sim.body.a_confirmar, 2);
  assert.strictEqual(sim.body.valor_a_confirmar, 5925);
  assert.ok(!pgLog.some((q) => /INSERT/.test(q.sql)), 'simulacao nao pode gravar');

  const semOk = await chamar({ bordero: '001524', simular: false });
  assert.strictEqual(semOk.code, 400);
  assert.strictEqual(semOk.body.codigo_erro, 'CONFIRMACAO_OBRIGATORIA');
  assert.ok(!pgLog.some((q) => /INSERT/.test(q.sql)));

  const conf = await chamar({ bordero: '001524', simular: false, confirmado_delmonte: true });
  assert.strictEqual(conf.code, 200, JSON.stringify(conf.body));
  assert.strictEqual(conf.body.confirmados, 2);
  const insLote = pgLog.find((q) => /INSERT INTO tab_boleto_envio_lote\s*\(/.test(q.sql));
  assert.strictEqual(insLote.p.bcod, '310');
  const insRet = pgLog.filter((q) => /INSERT INTO tab_boleto_envio_lote_retorno/.test(q.sql));
  assert.deepStrictEqual(insRet.map((q) => q.p.nn), ['00010008891', '00010008892']);   // NN da SE1
  assert.deepStrictEqual(insRet.map((q) => q.p.venc), ['20270111', '20270101']);       // vencimento registrado = VENCREA
  assert.strictEqual(sim.body.a_confirmar_lista[0].vencimento, '20270111');

  const borTeste = await chamar({ bordero: '001523', simular: false, confirmado_delmonte: true });
  assert.strictEqual(borTeste.code, 409);
  assert.strictEqual(borTeste.body.codigo_erro, 'BORDERO_TESTE');

  console.log('OK — boleto 310 (Vortx): todas as verificacoes passaram');
})().catch((e) => { console.error('FALHOU:', e.message); console.error(e.stack.split('\n').slice(1, 4).join('\n')); process.exit(1); });
