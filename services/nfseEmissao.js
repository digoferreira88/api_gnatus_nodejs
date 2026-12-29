// services/nfseEmissao.js — orquestra a emissão de NFS-e (Padrão Nacional/DPS) de
// uma NF de serviço (SF2 série C ou SV — a SV entrou em 05/11/2026) do Protheus:
//   nfseProtheus (lê a nota) → resolve cTribNac → nfseXml (monta DPS) →
//   nfseAssinatura (assina RSA-SHA1) → nfseBarretos (envia) → grava tab_nfse_emitida.
//
// Escreve no Postgres (tab_nfse_emitida). Trava de emissão dupla via "reserva"
// PENDENTE + índice único parcial (ver migration 83). No Protheus, a única escrita é
// a chave na SF2 pelo writeback acordado com o Diego, disparado em segundo plano após
// a emissão de PRODUÇÃO (nfseWriteback.gravarAposEmissao; desliga com
// NFSE_WRITEBACK_AUTO=0).
//
// Config (.env): NFSE_AMBIENTE (homologacao=restrita | producao), NFSE_IM,
// NFSE_CMUN, NFSE_OPSIMPNAC, NFSE_REGESPTRIB, NFSE_SERIE_DPS, NFSE_SERIE_DPS_MAP.
// Tributos no DPS (fiscal, 10/12/2026): NFSE_IBSCBS (padrão ligado; 0 desliga),
// NFSE_PISCOFINS (padrão ligado; 0 desliga), NFSE_PISCOFINS_CST (01), NFSE_PIS_ALIQ (0.65),
// NFSE_COFINS_ALIQ (3), NFSE_PISCOFINS_TPRET (0), NFSE_PTOTTRIB_FED (6.15), NFSE_NBS (0 desliga).
// CNPJ vem do cert.

const { buscarNotaServico, buscarMarcaEspelho, ehEspelho } = require('./nfseProtheus');
const { montarDps, ibgeMunicipio } = require('./nfseXml');
const { assinarXml, carregarCertificado } = require('./nfseAssinatura');
const { emitirDps, consultarDps, consultarNfse, ambiente } = require('./nfseBarretos');
const { gravarAposEmissao } = require('./nfseWriteback');

const soDig = (v) => String(v == null ? '' : v).replace(/\D/g, '');
const trim = (v) => String(v == null ? '' : v).trim();
// Env com número: vazio/inválido = padrão (Number('') daria 0 e zeraria uma alíquota).
const numEnv = (nome, padrao) => {
  const s = trim(process.env[nome]).replace(',', '.');
  const n = Number(s);
  return s !== '' && Number.isFinite(n) ? n : padrao;
};
const desligado = (v) => /^(0|false|off|nao|não)$/i.test(trim(v));

// Clientes com emissão de NFS-e SUSPENSA momentaneamente (ex.: cadastro pendente
// na prefeitura). Env NFSE_CLIENTES_EXCLUIDOS = CSV de "codigo" ou "codigo|loja".
// Reversível: remover da env + recarregar. Ex.: "166877|01" (I LOVE ODONTO).
function clientesExcluidos() {
  const set = new Set();
  String(process.env.NFSE_CLIENTES_EXCLUIDOS || '')
    .split(/[;,]/).map((s) => s.replace(/\s+/g, '').toUpperCase()).filter(Boolean)
    .forEach((e) => set.add(e));
  return set;
}
function clienteExcluido(cliente, loja) {
  const set = clientesExcluidos();
  if (!set.size) return false;
  const c = trim(cliente).toUpperCase(), l = trim(loja).toUpperCase();
  return set.has(c) || set.has(`${c}|${l}`);
}

// De-para produto → cTribNac (fallback enquanto o B1_CODISS não é preenchido no
// cadastro do Protheus). Fonte: planilha do fiscal (data/nfse-depara-servicos.json).
// Map codigo -> { cTribNac, cIndOp, nbs }. cIndOp/nbs entraram com a Reforma
// Tributária (IBS/CBS) — planilha "serviços atualizados" do fiscal (04/08/2026).
let _depara = null;
function depara() {
  if (_depara) return _depara;
  _depara = {};
  try {
    for (const r of require('../data/nfse-depara-servicos.json')) {
      const cod = trim(r.codigo);
      if (!cod) continue;
      _depara[cod] = {
        cTribNac: soDig(r.cTribNac), cIndOp: soDig(r.cIndOp), nbs: trim(r.nbs),
        aliqIss: (r.aliqIss == null || r.aliqIss === '') ? undefined : Number(r.aliqIss),  // 0 = não incidência de ISS
        // Tributação do ISS explícita (sobrepõe a regra da alíquota 0). Royalties 010675/010773
        // = 2 (Imunidade) + tpImunidade 1, definido pelo fiscal em 19/11/2026.
        tribIssqn: soDig(r.tribIssqn), tpImunidade: soDig(r.tpImunidade),
        // CST do PIS/COFINS só quando o produto foge do padrão (NFSE_PISCOFINS_CST, 01).
        cstPisCofins: soDig(r.cstPisCofins)
      };
    }
  } catch (e) { console.warn('nfseEmissao: de-para indisponível:', e.message); }
  return _depara;
}

function cnpjPrestador() {
  try {
    const s = carregarCertificado().subject || '';
    return soDig((s.split(':')[1] || s)) || soDig(process.env.NFSE_CNPJ || '09609356000100');
  } catch (e) { return soDig(process.env.NFSE_CNPJ || '09609356000100'); }
}

function config() {
  const amb = ambiente();                                   // 'homologacao' | 'producao'
  const ambienteRotulo = amb === 'producao' ? 'producao' : 'restrita';
  return {
    ambienteRotulo,
    cfg: {
      cnpjPrestador: cnpjPrestador(),
      inscricaoMunicipalPrestador: trim(process.env.NFSE_IM || '080701000506'),
      codigoMunicipioPrestador: trim(process.env.NFSE_CMUN || '3505500'),
      opSimpNac: Number(process.env.NFSE_OPSIMPNAC || 1),
      regEspTrib: Number(process.env.NFSE_REGESPTRIB || 0),
      serieDps: trim(process.env.NFSE_SERIE_DPS || '1'),
      tpAmb: amb === 'producao' ? 1 : 2,
      // Total aproximado dos tributos (Lei 12.741) em % — o municipal sai da alíquota do ISS
      // do de-para; federal 6,15 = PIS 0,65 + COFINS 3,00 + CSLL 1,00 + IR 1,50 (fiscal,
      // 10/12/2026; era 4,65) e estadual 0.
      pTotTribFed: numEnv('NFSE_PTOTTRIB_FED', 6.15),
      pTotTribEst: numEnv('NFSE_PTOTTRIB_EST', 0),
      // PIS/COFINS no DPS (tribFed/piscofins), como o portal: CST 01 (alíquota básica), base =
      // valor do serviço, 0,65% e 3,00%, tipo de retenção 0 (não retidos). Fiscal, 10/12/2026;
      // CST 01 confirmado em 11/12 (a planilha dizia 00 por engano), royalties inclusive (a
      // imunidade é só do ISS). Retenção por cliente: levantamento do fiscal pendente.
      // NFSE_PISCOFINS=0 desliga (não manda o grupo). O de-para pode trocar o CST por produto
      // (campo cstPisCofins).
      pisCofins: desligado(process.env.NFSE_PISCOFINS) ? null : {
        cst: trim(process.env.NFSE_PISCOFINS_CST) || '01',
        aliqPis: numEnv('NFSE_PIS_ALIQ', 0.65),
        aliqCofins: numEnv('NFSE_COFINS_ALIQ', 3),
        tpRet: trim(process.env.NFSE_PISCOFINS_TPRET) || '0'
      },
      // Folga (s) do dhEmi para trás: o Sefin recusa dhEmi à frente do relógio dele
      // (E0008, relógio do Sefin atrasado em dez/2026). Vazio = 60 s (padrão do nfseXml).
      dhEmiAtrasoS: process.env.NFSE_DHEMI_ATRASO_S,
      // 🔶 Reforma Tributária (IBS/CBS): CST 000 / cClassTrib 000001 / cIndOp do de-para,
      // DPS na versão 1.01 (ordem conferida no XSD oficial em 10/12/2026). Pedido do fiscal
      // em 10/12/2026. LIGADO por padrão; NFSE_IBSCBS=0 desliga (volta ao DPS 1.00 sem o grupo).
      ibsCbs: !desligado(process.env.NFSE_IBSCBS),
      versaoLeiaute: trim(process.env.NFSE_VERSAO_LEIAUTE || '')   // override manual; vazio = auto
    }
  };
}

// Série da nota no Protheus → série do DPS (numérica; entra no Id do DPS, que é a chave
// da recuperação por GET /dps). Cada série do Protheus precisa da SUA série de DPS: a
// numeração da SV recomeça em 000001 e, na mesma série de DPS da C, repetiria Ids.
//   C  → NFSE_SERIE_DPS ou 1 (a de sempre: não mudar, senão a recuperação das antigas quebra)
//   SV → 2 (conferido em 06/11/2026 no Sefin: série 2 nunca usada; a 3 tem notas feitas
//        à mão no portal, 01.08.01, então NÃO usar a 3)
//   4  → 4 (19/11/2026: o Protheus trocou a SV pela série 4). Conferido no Sefin: série de
//        DPS 4 só tem o nº 4 (teste de R$ 0,01 de 16/11, enviado por outro canal, o
//        "notagateway_v2.03"); nº 1–3 e 5–200 livres. Mesma série do Protheus de propósito:
//        se outro canal transmitir a mesma nota (série 4 + F2_DOC), o Id do DPS é igual e o
//        Sefin recusa a segunda, então não sai NFS-e em dobro.
// NFSE_SERIE_DPS_MAP="C=1;SV=2;4=4" sobrepõe. Série sem mapa, ou duas séries com a mesma série
// de DPS, não emitem (devolve o motivo em vez de cair num padrão).
const SERIE_DPS_PADRAO = { C: '1', SV: '2', 4: '4' };
function seriesDps() {
  const m = { ...SERIE_DPS_PADRAO, C: soDig(process.env.NFSE_SERIE_DPS) || SERIE_DPS_PADRAO.C };
  for (const par of String(process.env.NFSE_SERIE_DPS_MAP || '').split(/[;,]/)) {
    const [s, d] = par.split(/[=:]/).map(trim);
    if (s && soDig(d)) m[s.toUpperCase()] = soDig(d);
  }
  return m;
}
function serieDpsDe(serieProtheus) {
  const s = trim(serieProtheus).toUpperCase();
  const m = seriesDps();
  const sd = m[s];
  if (!sd) return { erro: `Série ${s || '(vazia)'} sem série de DPS configurada (NFSE_SERIE_DPS_MAP).` };
  const outra = Object.keys(m).find((k) => k !== s && Number(m[k]) === Number(sd));
  if (outra) return { erro: `Séries ${s} e ${outra} usam a mesma série de DPS (${sd}); os números se repetiriam.` };
  return { serieDps: sd };
}

// cTribNac → código de tributação MUNICIPAL de Barretos (cTribMun, 3 dígitos). Sem ele o
// Emissor Nacional recusa com E0312. Conferido em 06/11/2026 no ADN
// (GET /parametrizacao/3505500/{cTribNac}.{cTribMun}/historicoaliquotas = 200, vigente desde
// 29/09/2024) e confirmado pela NFS-e 14 emitida à mão no portal ("08.02.01 / 802").
// Barretos guardou o item da LC116 (4 dígitos) num campo de 3: "0802"→802, "1401"→140 —
// por isso 17.01/17.06 dão 170 e 17.22/17.23 dão 172. NÃO derivar pela regra: só código
// conferido. 01.06.01 e 01.08.01 NÃO estão cadastrados (varridos 001–999) → não emitem.
// NFSE_CTRIBMUN_MAP="010601=123;..." acrescenta/sobrepõe; NFSE_CTRIBMUN=0 volta a não mandar.
const CTRIBMUN_BARRETOS = {
  '140101': '140',   // 3% — manutenção/instalação
  '080201': '802',   // 3% — treinamento
  '030201': '302',   // 3% — cessão de uso de marca (royalties)
  '170101': '170',   // 5%
  '170601': '170',   // 5%
  '172301': '172',   // 3%  (a de-para do fiscal diz 5% p/ o 012088; vale a do município)
  '110401': '110',   // 3% — armazenagem
  '172201': '172',   // 5% — cobrança (OMNI)
  '100202': '100',   // 5% — corretagem (OMNI)
  // 5% — franquia (012736 tráfego pago, 012737 outras taxas). Fonte: planilha do fiscal de
  // 10/12/2026 (coluna "código complementar municipal" = 17.08.01.170, mesma coluna que bate
  // com os 9 acima). NÃO conferido no ADN (sem acesso nesta data): se vier E0312, é aqui.
  '170801': '170'
};
function cTribMunDe(ctribnac) {
  if (/^(0|false|off|nao|não)$/i.test(trim(process.env.NFSE_CTRIBMUN))) return { cTribMun: '', desligado: true };
  const m = { ...CTRIBMUN_BARRETOS };
  for (const par of String(process.env.NFSE_CTRIBMUN_MAP || '').split(/[;,]/)) {
    const [n, c] = par.split(/[=:]/).map(soDig);
    if (n && c) m[n] = c;
  }
  const c = m[soDig(ctribnac)];
  return c ? { cTribMun: c } : { erro: true };
}

// Elege o item principal e resolve cTribNac + cIndOp + NBS (todos sem pontos).
// Retorna { ctribnac, cIndOp, nbs, produto } — ctribnac vazio = não resolvido.
function resolverCtribNac(nota) {
  const itens = nota.itens || [];
  const principal = itens.find((i) => trim(i.itemListaServico))
    || itens.slice().sort((a, b) => (b.valorTotal || 0) - (a.valorTotal || 0))[0] || {};
  const produto = trim(principal.codigo);
  const dp = depara()[produto] || {};
  const ctribnac = soDig(principal.itemListaServico) || dp.cTribNac || '';  // 1) B1_CODISS  2) de-para
  return { ctribnac, cIndOp: dp.cIndOp || '', nbs: dp.nbs || '', aliqIss: dp.aliqIss, tribIssqn: dp.tribIssqn || '', tpImunidade: dp.tpImunidade || '', cstPisCofins: dp.cstPisCofins || '', produto };
}

// A NFS-e recuperada é desta nota? Confere tomador (CNPJ/CPF) e valor do serviço no XML.
// Necessário porque o Id do DPS usa o número da NF do Protheus, e já houve nota excluída
// e refeita com o número trocado entre clientes (002006/002007, 07/08/2026).
function nfseConfere(nfseXml, nota) {
  const x = String(nfseXml || '');
  const toma = (x.match(/<toma>([\s\S]*?)<\/toma>/) || [])[1] || '';
  const docToma = soDig((toma.match(/<(?:CNPJ|CPF)>(\d+)<\/(?:CNPJ|CPF)>/) || [])[1]);
  const vServ = Number((x.match(/<vServ>([\d.]+)<\/vServ>/) || [])[1]);
  const docNota = soDig(nota && nota.tomador && nota.tomador.cpfCnpj);
  return !!docToma && docToma === docNota && Math.abs(vServ - Number((nota && nota.valorServicos) || 0)) < 0.005;
}

// Emissor nacional: procura a NFS-e gerada a partir deste DPS (GET /dps/{id}). Usado
// quando o envio deu timeout/erro de conexão ou voltou "já emitida". Só aceita a chave
// se a NFS-e for desta nota; se for de outra, devolve { conflito, chaveEncontrada }.
// null = não achou (ou o destino não tem consulta, como o endpoint antigo da RLZ).
async function recuperarPorDps(dpsId, nota, tentativas = 2) {
  for (let i = 0; i < tentativas; i++) {
    if (i) await new Promise((res) => setTimeout(res, 5000));   // a NFS-e pode estar terminando de gerar
    try {
      const c = await consultarDps(dpsId);
      if (c.indisponivel) return null;
      if (!c.encontrada) continue;
      const n = await consultarNfse(c.chaveAcesso);
      if (n.ok && nfseConfere(n.nfseXml, nota)) {
        return { ok: true, httpStatus: 200, chaveAcesso: c.chaveAcesso, nfseXml: n.nfseXml, erros: [], alertas: [], recuperada: true };
      }
      return { ok: false, conflito: true, chaveEncontrada: c.chaveAcesso, xmlConferido: !!n.ok };
    } catch (e) { /* tenta de novo */ }
  }
  return null;
}

// UPDATE de finalização da linha reservada. `f` traz só os campos a gravar.
async function finalizar(Pg, id, f) {
  const rows = await Pg.connectAndQuery(`
    UPDATE tab_nfse_emitida SET
      status        = @st,
      cliente_nome  = COALESCE(@nome, cliente_nome),
      valor         = COALESCE(@val,  valor),
      discriminacao = COALESCE(@disc, discriminacao),
      ctribnac      = COALESCE(@ct,   ctribnac),
      dps_id        = COALESCE(@dpsid, dps_id),
      dps_xml       = COALESCE(@dpsxml, dps_xml),
      nfse_chave    = COALESCE(@chave, nfse_chave),
      nfse_xml      = COALESCE(@nfsexml, nfse_xml),
      retorno       = COALESCE(@ret::jsonb, retorno),
      erros         = COALESCE(@err::jsonb, erros),
      emitido_em    = CASE WHEN @emitida::boolean THEN NOW() ELSE emitido_em END,
      atualizado_em = NOW()
    WHERE id = @id
    RETURNING id, status, nfse_chave`,
    {
      id, st: f.status, emitida: f.status === 'EMITIDA',
      nome: f.cliente_nome != null ? f.cliente_nome : null,
      val: f.valor != null ? f.valor : null,
      disc: f.discriminacao != null ? f.discriminacao : null,
      ct: f.ctribnac || null,
      dpsid: f.dps_id || null, dpsxml: f.dps_xml || null,
      chave: f.nfse_chave || null, nfsexml: f.nfse_xml || null,
      ret: f.retorno ? JSON.stringify(f.retorno) : null,
      err: f.erros ? JSON.stringify(f.erros) : null
    });
  return rows[0];
}

// Pendências do cadastro do tomador (SA1) que fazem o Sefin recusar a DPS inteira com
// E1235 "Falha no esquema XML do DF-e" — mensagem que não diz ao fiscal o que corrigir.
// Caso real: 4/000175 (09/12/2026), cliente 000004/01 sem A1_CGC e sem A1_CEP. Só barra
// o que o XSD recusa de qualquer jeito (CPF 11 / CNPJ 14, CEP 8, município IBGE).
function pendenciasTomador(t) {
  const tom = t || {};
  const p = [];
  const doc = soDig(tom.cpfCnpj);
  if (!doc) p.push('sem CPF/CNPJ');
  else if (doc.length !== 11 && doc.length !== 14) p.push(`CPF/CNPJ inválido (${doc.length} dígitos)`);
  const cep = soDig(tom.cep);
  if (!cep) p.push('sem CEP');
  else if (cep.length !== 8) p.push(`CEP inválido (${cep.length} dígitos)`);
  if (!(tom.codMunicipioIbge || ibgeMunicipio(tom.uf, tom.codMunicipio))) p.push('sem município (A1_COD_MUN/A1_EST)');
  return p;
}

// Emite (ou devolve a emissão já feita) da nota {serie, doc, cliente, loja}.
async function emitirNota(app, { serie = 'C', doc, cliente, loja, user, observacao }) {
  const { Pg, Protheus } = app.services;
  const { ambienteRotulo, cfg } = config();
  const k = { filial: '01', serie: trim(serie), doc: trim(doc), cliente: trim(cliente), loja: trim(loja) };
  const por = trim(user && (user.EMAIL || user.NOME)) || 'sistema';

  // Cliente com emissão suspensa (cadastro pendente na prefeitura, etc.) → não emite.
  // Não cria reserva nem toca o Protheus; só sinaliza pra quem chamou.
  if (clienteExcluido(k.cliente, k.loja)) {
    return { ok: false, excluida: true, motivo: 'CLIENTE_EXCLUIDO', id: null, cliente: k.cliente, loja: k.loja };
  }

  // Espelho de NFS-e emitida fora da intranet (Asaas/Sagil): a NFS-e já existe. Barra antes
  // da reserva e do envio. Se a consulta falhar, a exceção sobe e nada é emitido.
  const marca = await buscarMarcaEspelho(Protheus, k);
  // Sem nota confirmada no banco não segue: a leitura seguinte usa NOLOCK e poderia pegar
  // uma nota ainda sendo gravada, sem as marcas do espelho.
  if (!marca) {
    return { ok: false, erro: 'NAO_ENCONTRADA', id: null,
      mensagem: `Nota ${k.serie}/${k.doc} (cliente ${k.cliente}/${k.loja}) não encontrada na SF2 ou ainda sendo gravada. Atualize a Fila e tente de novo.` };
  }
  if (ehEspelho(marca, false)) {
    const nossa = await Pg.connectAndQuery(`
      SELECT id FROM tab_nfse_emitida
       WHERE filial=@f AND serie=@s AND doc=@d AND cliente=@c AND loja=@l
         AND ambiente='producao' AND status='EMITIDA' LIMIT 1`,
      { f: k.filial, s: k.serie, d: k.doc, c: k.cliente, l: k.loja });
    if (ehEspelho(marca, nossa.length > 0)) {
      return { ok: false, erro: 'NFSE_ESPELHO', id: null,
        mensagem: `A nota ${k.serie}/${k.doc} já tem NFS-e emitida fora da intranet (cópia no Protheus). Não emitir de novo.` };
    }
  }

  // 1) reserva a emissão (INSERT PENDENTE). Conflito = já EMITIDA ou em andamento.
  const ins = await Pg.connectAndQuery(`
    INSERT INTO tab_nfse_emitida (filial, serie, doc, cliente, loja, ambiente, status, emitido_por)
    VALUES (@f, @s, @d, @c, @l, @amb, 'PENDENTE', @por)
    ON CONFLICT (filial, serie, doc, cliente, loja, ambiente) WHERE status IN ('PENDENTE', 'EMITIDA')
    DO NOTHING
    RETURNING id`,
    { f: k.filial, s: k.serie, d: k.doc, c: k.cliente, l: k.loja, amb: ambienteRotulo, por });
  if (!ins.length) {
    const ex = await Pg.connectAndQuery(`
      SELECT id, status, nfse_chave, emitido_em FROM tab_nfse_emitida
       WHERE filial=@f AND serie=@s AND doc=@d AND cliente=@c AND loja=@l AND ambiente=@amb
         AND status IN ('PENDENTE','EMITIDA') ORDER BY id DESC LIMIT 1`,
      { f: k.filial, s: k.serie, d: k.doc, c: k.cliente, l: k.loja, amb: ambienteRotulo });
    const e = ex[0] || {};
    return { ok: e.status === 'EMITIDA', jaEmitida: e.status === 'EMITIDA', emAndamento: e.status === 'PENDENTE', id: e.id, chave: e.nfse_chave || null };
  }
  const id = ins[0].id;

  try {
    const sd = serieDpsDe(k.serie);
    if (sd.erro) {
      await finalizar(Pg, id, { status: 'ERRO', erros: [{ Codigo: 'SERIE_SEM_DPS', Descricao: sd.erro }] });
      return { ok: false, erro: 'SERIE_SEM_DPS', id };
    }
    cfg.serieDps = sd.serieDps;

    const nota = await buscarNotaServico(Protheus, k);
    if (!nota) {
      await finalizar(Pg, id, { status: 'ERRO', erros: [{ Codigo: 'NAO_ENCONTRADA', Descricao: `Nota ${serie}/${doc} (cliente ${cliente}/${loja}) não encontrada na SF2.` }] });
      return { ok: false, erro: 'NAO_ENCONTRADA', id };
    }

    // Observação do usuário → anexada à discriminação do serviço (xDescServ do DPS).
    // Campo comprovadamente aceito; evita mexer na estrutura do XML em produção.
    const obs = trim(observacao).slice(0, 500);
    if (obs) nota.discriminacao = (trim(nota.discriminacao) + ' | Obs.: ' + obs).slice(0, 2000);   // xDescServ: até 2000

    const { ctribnac, cIndOp, nbs, aliqIss, tribIssqn, tpImunidade, cstPisCofins, produto } = resolverCtribNac(nota);
    const dados = {
      cliente_nome: trim(nota.tomador && nota.tomador.razaoSocial).slice(0, 200),
      valor: nota.valorServicos, discriminacao: trim(nota.discriminacao).slice(0, 4000), ctribnac
    };
    const pend = pendenciasTomador(nota.tomador);
    if (pend.length) {
      await finalizar(Pg, id, { ...dados, status: 'ERRO', erros: [{ Codigo: 'CADASTRO_CLIENTE', Descricao: `Cadastro do cliente ${k.cliente}/${k.loja} incompleto no Protheus: ${pend.join(', ')}. Corrija o cadastro (SA1) e emita de novo — não precisa refaturar.` }] });
      return { ok: false, erro: 'CADASTRO_CLIENTE', pendencias: pend, id };
    }

    if (!ctribnac) {
      await finalizar(Pg, id, { ...dados, status: 'ERRO', erros: [{ Codigo: 'SEM_CTRIBNAC', Descricao: `Serviço sem código de tributação nacional (produto ${produto}). Preencha o B1_CODISS ou o de-para.` }] });
      return { ok: false, erro: 'SEM_CTRIBNAC', produto, id };
    }

    const tm = cTribMunDe(ctribnac);
    if (tm.erro) {
      const fmt = ctribnac.replace(/^(\d{2})(\d{2})(\d{2})$/, '$1.$2.$3');
      await finalizar(Pg, id, { ...dados, status: 'ERRO', erros: [{ Codigo: 'SEM_CTRIBMUN', Descricao: `O serviço ${fmt} (produto ${produto}) não está cadastrado em Barretos no Sistema Nacional (sem código municipal). Confira no portal nacional qual código a Prefeitura oferece para esse serviço, ou peça o cadastro à Prefeitura.` }] });
      return { ok: false, erro: 'SEM_CTRIBMUN', produto, id };
    }

    cfg.cTribNacPadrao = ctribnac;
    cfg.cTribMun = tm.cTribMun;   // código municipal de Barretos (obrigatório no Emissor Nacional)
    cfg.cIndOp = cIndOp;     // IBS/CBS: indicador da operação (por serviço, de-para)
    cfg.cNBS = desligado(process.env.NFSE_NBS) ? '' : nbs;   // item da NBS (de-para); NFSE_NBS=0 não manda
    if (cfg.pisCofins && cstPisCofins) cfg.pisCofins = { ...cfg.pisCofins, cst: cstPisCofins };
    cfg.aliqIss = aliqIss;   // ISS: alíquota do de-para (0 = NÃO INCIDÊNCIA → tribISSQN=4)
    cfg.tribIssqn = tribIssqn;       // ISS explícito no de-para (2 = Imunidade), vence a regra acima
    cfg.tpImunidade = tpImunidade;   // tipo da imunidade (obrigatório quando tribIssqn = 2)
    const { xml, id: dpsId } = montarDps(nota, cfg);
    const signed = assinarXml(xml);                          // RSA-SHA1 (default, exigido por Barretos v1.00)
    let r;
    try {
      r = await emitirDps(signed);
    } catch (e) {
      // timeout/conexão: a NFS-e pode ter sido gerada mesmo assim (ambiguidade de timeout)
      r = { ok: false, httpStatus: 0, excecao: true, erros: [{ Codigo: 'EXCECAO', Descricao: e.message }], alertas: [] };
    }
    // Timeout ou "já emitida": tenta recuperar a chave pelo Id do DPS (emissor nacional).
    let recuperacao = null;
    if (!r.ok && (r.excecao || provavelmenteEmitida(r.erros))) {
      recuperacao = await recuperarPorDps(dpsId, nota);
      if (recuperacao && recuperacao.ok) r = recuperacao;
      else if (recuperacao && recuperacao.conflito) {
        r.erros = [{ Codigo: 'DPS_JA_USADO', Descricao: `Já existe NFS-e com este número de DPS para outro tomador/valor (chave ${recuperacao.chaveEncontrada}). Confira com o fiscal antes de reemitir.` }, ...(r.erros || [])];
      }
    }
    const status = r.ok ? 'EMITIDA' : (r.excecao ? 'ERRO' : (r.erros && r.erros.length ? 'REJEITADA' : 'ERRO'));
    await finalizar(Pg, id, {
      ...dados, status, dps_id: dpsId, dps_xml: signed,
      nfse_chave: r.chaveAcesso, nfse_xml: r.nfseXml,
      retorno: {
        httpStatus: r.httpStatus, ok: r.ok, alertas: r.alertas || [],
        ...(r.recuperada ? { recuperadaPorDps: true } : {}),
        ...(recuperacao && recuperacao.conflito ? { conflitoDps: recuperacao.chaveEncontrada } : {})
      },
      erros: r.erros || []
    });
    // Grava a chave no Protheus em segundo plano (sem await: a emissão não espera o ERP).
    if (r.ok && ambienteRotulo === 'producao') gravarAposEmissao(app, id, { por, origem: 'emissao' });
    return { ok: r.ok, status, id, chave: r.chaveAcesso || null, httpStatus: r.httpStatus, erros: r.erros || [], ctribnac };
  } catch (e) {
    await finalizar(Pg, id, { status: 'ERRO', erros: [{ Codigo: 'EXCECAO', Descricao: e.message }] });
    return { ok: false, erro: 'EXCECAO', mensagem: e.message, id };
  }
}

// Erros da prefeitura/ADN que indicam que a NFS-e PROVAVELMENTE FOI criada apesar da
// resposta de erro (ambiguidade de timeout): o ADN nacional trava (504) DEPOIS de gerar
// a nota, ou o retry bate em "já escriturada"/"chave já compartilhada com o ADN". Nesses
// casos a chave existe no portal e o registro deve ser reconciliado (informar-chave).
function provavelmenteEmitida(erros) {
  const txt = (Array.isArray(erros)
    ? erros.map((e) => `${(e && e.Codigo) || ''} ${(e && e.Descricao) || ''} ${(e && e.Complemento) || ''}`).join(' ')
    : String(erros || '')).toLowerCase();
  return /504\s*gateway|compartilhada com o adn|j[áa] escriturada|\be1268\b|\be0014\b/.test(txt);
}

module.exports = { emitirNota, pendenciasTomador, resolverCtribNac, config, depara, cnpjPrestador, clienteExcluido, provavelmenteEmitida, recuperarPorDps, nfseConfere, serieDpsDe, seriesDps, cTribMunDe, CTRIBMUN_BARRETOS };
