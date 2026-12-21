// POST /financeiro/boleto-310-importar-retorno
// Body: { conteudo_base64, nome_arquivo?, simular? }
//
// Banco 310 (Vortx DTVM, cobranca em garantia da DelMonte): le o arquivo que a
// DelMonte manda com os titulos EM ABERTO la' (1031arqRetornoAbe.ret, CNAB 400
// padrao Bradesco) e coloca no fluxo de boletos (PDF, disparo, portal) SO os
// titulos que constam nele com nosso numero, valor e vencimento iguais aos da
// SE1. A regra esta em BoletoVortx.planejarRetorno.
//
// O arquivo e' posicao, nao movimento: a ocorrencia vem 00 e nao traz pagamento.
// Linha com outra ocorrencia (ex.: 06, liquidacao) nao e' tratada aqui — volta
// contada em `outras_ocorrencias`. A baixa do 310 continua vindo do Protheus.
//
// Grava 1 lote RETORNADO por borderô (BoletoAdotar.criarLotesRetroativos).
// Reimportar o mesmo arquivo nao duplica: o que ja esta num lote 310 e' pulado.
//
// simular:true (default) -> so mostra o que seria feito. Permissao 8005.
// Nada e' gravado no Protheus nem enviado ao cliente.

const requirePerm = (app) => require('../../middlewares/requirePerm')(app)([8005]);
const Auditoria = require('../../services/auditoria');
const BoletoAdotar = require('../../services/boletoAdotar');
const BoletoVortx = require('../../services/boletoVortx');
const Cnab = require('../../services/cnabRetornoFiltro');

const trim = (v) => String(v == null ? '' : v).trim();
const N = (v) => Number(v || 0);
const soma = (l) => Math.round(l.reduce((s, t) => s + N(t.valor), 0) * 100) / 100;

// Uma gravacao por vez: sao milhares de INSERTs, e um segundo clique (ou a tela
// que desistiu de esperar) criaria os mesmos lotes em paralelo. A API roda numa
// instancia so (pm2), entao basta a trava em memoria.
let gravando = false;

// Resumo por borderô, na ordem do numero.
function porBordero(plano) {
  const m = new Map();
  const de = (b) => {
    if (!m.has(b)) m.set(b, { bordero: b, a_importar: 0, valor: 0, ja_importados: 0, ignorados: 0, fora_do_arquivo: 0 });
    return m.get(b);
  };
  plano.a_importar.forEach((t) => { const g = de(trim(t.bordero)); g.a_importar++; g.valor += N(t.valor); });
  plano.ja_importados.forEach((x) => { de(x.bordero).ja_importados++; });
  plano.ignorados.filter((x) => x.bordero).forEach((x) => { de(x.bordero).ignorados++; });
  plano.fora_do_arquivo.forEach((t) => { de(trim(t.bordero)).fora_do_arquivo++; });
  return [...m.values()].map((g) => ({ ...g, valor: Math.round(g.valor * 100) / 100 }))
    .sort((a, b) => a.bordero.localeCompare(b.bordero));
}

module.exports = (app) => ({
  verb: 'post',
  route: '/boleto-310-importar-retorno',
  middlewares: [requirePerm(app)],

  handler: async (req, res) => {
    const { Pg, Protheus } = app.services;
    const user = req.user && req.user[0];
    const simular = req.body?.simular !== false;
    const nomeArquivo = trim(req.body?.nome_arquivo).slice(0, 120) || '(sem nome)';
    const texto = Buffer.from(trim(req.body?.conteudo_base64), 'base64').toString('latin1');

    if (!texto) {
      return res.status(400).json({ codigo_erro: 'ARQUIVO_VAZIO', message: 'Envie o arquivo de retorno da Del Monte (.ret).' });
    }
    // Os FIDCs usam o MESMO layout: so o nome no header diz de quem e' o arquivo.
    const header = texto.split(/\r?\n/)[0] || '';
    if (!/^02RETORNO/.test(header) || !/DEL MONTE/i.test(header.slice(76, 94))) {
      return res.status(400).json({ codigo_erro: 'ARQUIVO_OUTRO_BANCO',
        message: 'Este arquivo não é um retorno da Del Monte (o cabeçalho não traz o nome do fundo).' });
    }
    const detalhes = Cnab.parseDetalhesBradesco(texto);
    if (!detalhes.length) {
      return res.status(400).json({ codigo_erro: 'ARQUIVO_SEM_TITULOS', message: 'O arquivo não tem nenhuma linha de título.' });
    }
    if (!simular && gravando) {
      return res.status(409).json({ codigo_erro: 'EM_ANDAMENTO',
        message: 'Já existe uma importação do banco 310 em andamento. Aguarde alguns minutos e confira de novo.' });
    }
    if (!simular) gravando = true;

    try {
      const titulos = await Protheus.connectAndQuery(`
        SELECT RTRIM(E1_PREFIXO) prefixo, RTRIM(E1_NUM) numero, RTRIM(E1_PARCELA) parcela,
               RTRIM(E1_TIPO) tipo, RTRIM(E1_CLIENTE) cliente_cod, RTRIM(E1_LOJA) cliente_loja,
               RTRIM(E1_NOMCLI) cliente_nome, RTRIM(E1_NUMBCO) numbco, RTRIM(E1_PORTADO) portador,
               RTRIM(E1_AGEDEP) agencia, RTRIM(E1_CONTA) conta, RTRIM(E1_NUMBOR) bordero,
               E1_VALOR valor, E1_SALDO saldo, RTRIM(E1_STATUS) status,
               RTRIM(E1_VENCREA) vencimento, RTRIM(E1_VENCTO) vencto
          FROM SE1010 WITH (NOLOCK)
         WHERE D_E_L_E_T_ <> '*' AND E1_FILIAL = '01'
           AND RTRIM(E1_PORTADO) = @banco
           AND RTRIM(E1_TIPO) NOT IN ('RA','NCC')
         ORDER BY E1_NUMBOR, E1_NUM, E1_PARCELA`, { banco: BoletoVortx.BANCO });

      const emLotes = await BoletoAdotar.lotesPorTitulo({ Pg, titulos });
      const plano = BoletoVortx.planejarRetorno({ detalhes, titulos, emLotes });

      const porMotivo = {};
      plano.ignorados.forEach((x) => { porMotivo[x.motivo] = (porMotivo[x.motivo] || 0) + 1; });
      const resumo = {
        arquivo: nomeArquivo,
        data_arquivo: BoletoVortx.ddmmaaParaIso(header.slice(94, 100)),
        linhas: detalhes.length,
        a_importar: plano.a_importar.length,
        valor_a_importar: soma(plano.a_importar),
        ja_importados: plano.ja_importados.length,
        ignorados: plano.ignorados.length,
        ignorados_por_motivo: porMotivo,
        fora_do_arquivo: plano.fora_do_arquivo.length,
        valor_fora_do_arquivo: soma(plano.fora_do_arquivo),
        sem_identificacao: plano.sem_identificacao,
        outras_ocorrencias: plano.outras_ocorrencias,
        borderos: porBordero(plano)
      };
      const listas = {
        ignorados_lista: plano.ignorados,
        fora_do_arquivo_lista: plano.fora_do_arquivo.map((t) => ({
          titulo: BoletoVortx.tituloDe(t), bordero: trim(t.bordero), cliente: trim(t.cliente_nome),
          valor: N(t.valor), vencimento: BoletoVortx.vencimentoRegistrado(t)
        }))
      };

      if (simular || !plano.a_importar.length) {
        return res.json({ ok: true, simular, ...(simular ? {} : { importados: 0, lotes: [] }), ...resumo, ...listas,
          mensagem: plano.a_importar.length
            ? `${plano.a_importar.length} título(s) ficariam disponíveis para disparo.`
            : 'Nada novo a importar neste arquivo.' });
      }

      const quem = trim(user?.NOME) || 'usuário';
      const lotes = [];
      let importados = 0;
      for (const { bordero } of resumo.borderos.filter((b) => b.a_importar)) {
        const r = await BoletoAdotar.criarLotesRetroativos({
          Pg, Protheus, user,
          titulos: plano.a_importar.filter((t) => trim(t.bordero) === bordero),
          rotulo: `borderô ${bordero} confirmado`,
          ocorrenciaDesc: 'Registro confirmado pelo retorno da DelMonte (banco 310)',
          observacao: `Lote do banco 310 (Vortx/DelMonte) criado em ${new Date().toISOString()} por ${quem} `
            + `a partir do arquivo ${nomeArquivo}. Borderô ${bordero}: só entraram os títulos que constam no arquivo `
            + 'com nosso número, valor e vencimento iguais aos da SE1.'
        });
        importados += r.adotados;
        r.lotes.forEach((l) => lotes.push(l.id));
      }

      Auditoria.registrar(app, {
        modulo: 'Financeiro', submodulo: 'EnvioBoleto',
        acao: 'IMPORTAR_RET_310', severidade: 'CRITICO', req,
        entidade: 'lote', entidadeId: lotes.join(','),
        descricao: `Importou ${importados} título(s) do banco 310 (Vortx/DelMonte) pelo arquivo ${nomeArquivo}`
          + ` — R$ ${resumo.valor_a_importar.toFixed(2)}. Lotes: ${lotes.join(',')}`,
        meta: { ...resumo, lotes }
      });

      return res.json({ ok: true, simular: false, importados, lotes, ...resumo, ...listas,
        mensagem: `${importados} título(s) importados. Ficam disponíveis em "Disparar boletos".` });
    } catch (err) {
      console.error('boleto-310-importar-retorno:', err);
      return res.status(500).json({ message: 'Erro: ' + err.message });
    } finally {
      if (!simular) gravando = false;
    }
  }
});
