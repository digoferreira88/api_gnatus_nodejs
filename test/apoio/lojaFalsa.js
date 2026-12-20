// Apoio dos testes do fluxo de pedidos Shopify: staging e fila com memória, para testar o
// caminho inteiro (montar, aprovar, enviar, conciliar) sem conectar em nada.

// SZ6010 em memória: guarda as linhas gravadas e responde às contagens por Z6_IDPORTAL.
// `quedas` = quantas vezes a conexão cai DEPOIS de o comando ter valido: o
// services/protheus.js repete sozinho o comando nesse caso, e aqui também.
// `pedidosErp` = SC5 e SC6: { id_externo: [numero, documento, soma dos itens] }, o que o
// PedidoVenda/incluir criou.
function stagingComMemoria({ quedas = 0, linhas = [], cliente = null, bloqueados = [], pedidosErp = {} } = {}) {
  const tab = [...linhas];
  const inserts = [];
  const executar = (sql, p) => {
    if (/C5_IDPORTA = @id/.test(sql)) return pedidosErp[p.id] ? [{ num: pedidosErp[p.id][0] }] : [];
    if (/C5_NUM = @numero/.test(sql)) return Object.values(pedidosErp).filter(([num]) => num === p.numero).map(([, cgc]) => ({ cgc }));
    if (/SC6010/.test(sql)) return Object.values(pedidosErp).filter(([num]) => num === p.numero).map(([, , total]) => ({ total }));
    if (/SA1010/.test(sql)) return cliente ? [cliente] : [];
    if (/SB1010/.test(sql)) {
      return Object.values(p).map((cod) => ({ cod, bloq: bloqueados.includes(cod) ? '1' : '2', descricao: 'PECA', tipo: 'MR', ipi: 0, origem: '0' }));
    }
    if (/CC2010/.test(sql)) return [{ cod_mun: '05500', nome: 'BARRETOS' }];
    if (/INSERT INTO MURO\.dbo\.SZ6010/.test(sql)) {
      inserts.push({ sql, params: p });
      const protegido = /NOT EXISTS \(SELECT 1 FROM MURO\.dbo\.SZ6010 WITH \(UPDLOCK, HOLDLOCK\) WHERE Z6_IDPORTAL = @id\)/.test(sql);
      if (protegido && tab.some((l) => l.id === p.id)) return [];
      const sufixos = Object.keys(p).filter((k) => /^produto\d*$/.test(k)).map((k) => k.slice('produto'.length));
      for (const i of sufixos) {
        tab.push({ id: p.id, produto: p['produto' + i], qtd: p['qtd' + i], preco: p['preco' + i], frete: p.frete, num: '' });
      }
      return [];
    }
    const minhas = tab.filter((l) => l.id === p.id);
    return [{ n: minhas.length, linhas: minhas.length, com_numero: minhas.filter((l) => l.num).length,
      pedido: minhas.map((l) => l.num).sort().pop() || '' }];
  };
  return {
    tab, inserts, bloqueados, pedidosErp,
    // O que a rotina do Protheus faz: põe o número do pedido em `n` linhas.
    numerar(num, n = Infinity) { tab.filter((l) => !l.num).slice(0, n).forEach((l) => { l.num = num; }); },
    connectAndQuery: async (sql, p) => {
      const r = executar(sql, p);
      if (/INSERT/.test(sql) && quedas > 0) { quedas--; return executar(sql, p); }
      return r;
    }
  };
}

// tab_shopify_pedido em memória. Entende só o que o fluxo usa: SET coluna = @param/NOW()/NULL,
// filtro por (loja, order_number), por status, por simulado_em e pela tentativa em aberto
// (envio_resultado, com ou sem os 15 minutos), e RETURNING.
function filaComMemoria(linhas = []) {
  const tab = new Map();
  const logs = [];
  const chave = (loja, n) => `${loja}|${Number(n)}`;
  for (const l of linhas) tab.set(chave(l.loja, l.order_number), { pedido_erp: null, erro: null, simulado_em: null, envio_em: null, envio_resultado: null, ...l });
  const statusDe = (trecho) => {
    const lista = trecho.match(/status IN \(([^)]*)\)/);
    if (lista) return lista[1].match(/\w+/g);
    const um = trecho.match(/status = '(\w+)'/);
    return um ? [um[1]] : null;
  };
  const aberta = (l) => ['enviando', 'incerto'].includes(l.envio_resultado);
  const recente = (l) => Date.now() - new Date(l.envio_em) < 15 * 60000;
  return {
    logs,
    linha: (loja, n) => tab.get(chave(loja, n)),
    connectAndQuery: async (sql, p = {}) => {
      await null;
      if (/INSERT INTO tab_shopify_pedido_log/.test(sql)) { logs.push({ n: p.n, origem: p.o, acao: p.a, detalhe: p.d }); return []; }
      const corte = sql.lastIndexOf('WHERE');
      const onde = sql.slice(corte);
      const st = statusDe(onde);
      const serve = (l) => l.loja === p.loja && (p.n === undefined || l.order_number === p.n)
        && (!st || st.includes(l.status)) && !(/status = @de\b/.test(onde) && l.status !== p.de)
        && !(/\bsimulado_em IS NULL/.test(onde) && l.simulado_em && !(/OR envio_resultado IN/.test(onde) && aberta(l)))
        && !(/envio_resultado NOT IN \('enviando', 'incerto'\)/.test(onde) && aberta(l) && (!/envio_em < NOW/.test(onde) || recente(l)));
      const achadas = [...tab.values()].filter(serve);
      if (/^\s*SELECT/.test(sql)) return achadas.map((l) => ({ ...l }));
      if (!/^\s*UPDATE tab_shopify_pedido/.test(sql)) throw new Error('SQL que a fila falsa não conhece: ' + sql);
      const set = sql.slice(sql.indexOf('SET'), corte);
      for (const l of achadas) {
        for (const [, col, par] of set.matchAll(/(\w+) = @(\w+)/g)) l[col] = p[par];
        for (const [, col] of set.matchAll(/(\w+) = NOW\(\)/g)) l[col] = new Date();
        for (const [, col] of set.matchAll(/(\w+) = NULL/g)) l[col] = null;
        for (const [, col, v] of set.matchAll(/(\w+) = '(\w+)'/g)) l[col] = v;
      }
      return /RETURNING/.test(sql) ? achadas.map((l) => ({ ...l })) : [];
    }
  };
}

const dinheiro = (v) => ({ shopMoney: { amount: Number(v).toFixed(2) } });

// Pedido da loja B2C como a Admin API devolve. itens = [[sku, quantidade, preço], ...]
function pedidoDaLoja({ numero = 1050, itens = [['008273', 1, 100]], frete = 0, situacao = 'PAID', gateways = ['Getnet Pix'],
  tipo = 'pix', origem = 'site', parcelas = 1, cancelado = null } = {}) {
  const total = itens.reduce((s, [, q, v]) => s + q * v, 0) + frete;
  const erp = { v: 1, modo: 'unica', descontoPixCents: 0, partes: [
    { formaId: tipo, tipo, origem, nome: tipo, parcelas, valorCents: Math.round(total * 100), jurosCents: 0, integra: true }] };
  return {
    id: `gid://shopify/Order/${numero}`, name: `#${numero}`, number: numero, createdAt: '2026-12-18T10:00:00Z',
    displayFinancialStatus: situacao, cancelledAt: cancelado, tags: ['forca-de-vendas'],
    currentTotalPriceSet: dinheiro(total), currentShippingPriceSet: dinheiro(frete), totalDiscountsSet: dinheiro(0),
    paymentGatewayNames: gateways,
    customAttributes: [{ key: '_pagamento_erp', value: JSON.stringify(erp) }],
    localizedFields: { nodes: [{ key: 'TAX_CREDENTIAL_BR', value: '529.982.247-25' }] },
    customer: { firstName: 'Ana', lastName: 'Teste', email: 'ana@exemplo.com', phone: '+5516999998888',
      genero: { value: 'F' }, nascimento: { value: '1990-05-17' }, bairro: { value: 'Centro' },
      defaultAddress: { address1: 'Rua X, 282', city: 'Barretos', provinceCode: 'SP', zip: '14780-000' } },
    shippingAddress: { address1: 'Rua X, 282', city: 'Barretos', provinceCode: 'SP', zip: '14780-000' },
    shippingLines: { nodes: [] },
    lineItems: { pageInfo: { hasNextPage: false }, nodes: itens.map(([sku, quantity, preco]) => ({
      sku, name: sku, quantity, originalUnitPriceSet: dinheiro(preco), discountAllocations: [] })) }
  };
}

const CLIENTE = { cod: '012345', loja: '01', nome: 'ANA TESTE', bloqueado: '2', uf: 'SP', cep: '14780000' };

module.exports = { stagingComMemoria, filaComMemoria, pedidoDaLoja, CLIENTE };
