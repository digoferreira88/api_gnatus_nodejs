// GET /fiscal/nfse/emitidas?inicio=&fim=&status=&ambiente=
// Histórico de emissões de NFS-e (tab_nfse_emitida), sem os XMLs grandes (baixe
// pelo /fiscal/nfse/xml). Perm 16001.

const requirePerm = (app) => require('../../middlewares/requirePerm')(app)([16001, 0]);
const { config, provavelmenteEmitida } = require('../../services/nfseEmissao');
const trim = (v) => String(v == null ? '' : v).trim();

module.exports = (app) => ({
  verb: 'get',
  route: '/nfse/emitidas',
  middlewares: [requirePerm(app)],

  handler: async (req, res) => {
    const { Pg } = app.services;
    const hoje = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    const inicio = trim(req.query.inicio) || ymd(new Date(hoje.getTime() - 30 * 864e5));
    const fim = trim(req.query.fim) || ymd(hoje);
    const status = trim(req.query.status);
    const ambiente = trim(req.query.ambiente) || config().ambienteRotulo;

    // Vale o dia da EMISSÃO: nota emitida no portal e registrada depois aparece no dia em que saiu.
    // Tentativa sem NFS-e não tem data de emissão: vale o dia em que foi feita.
    // Sempre no dia de Brasília: o banco da VPS roda em UTC, e a nota das 21h30 cairia no dia seguinte.
    const DATA = 'COALESCE(emitido_em, criado_em)';
    const inicioDoDia = (dia) => `(${dia})::timestamp AT TIME ZONE 'America/Sao_Paulo'`;
    const cond = [`ambiente = @amb`, `${DATA} >= ${inicioDoDia('@ini::date')}`, `${DATA} < ${inicioDoDia('@fim::date + 1')}`];
    const params = { amb: ambiente, ini: inicio, fim };
    if (status) { cond.push(`status = @st`); params.st = status; }

    let rows;
    try {
      rows = await Pg.connectAndQuery(`
        SELECT id, serie, doc, cliente, loja, cliente_nome, valor, ctribnac, ambiente,
               status, nfse_chave, nfse_numero, dps_id, writeback, erros,
               retorno->'writeback'->>'erro' AS wb_erro, retorno->'writeback'->>'at' AS wb_at,
               (dps_xml IS NOT NULL) AS tem_dps, (nfse_xml IS NOT NULL) AS tem_nfse,
               emitido_por, emitido_em, criado_em
          FROM tab_nfse_emitida
         WHERE ${cond.join(' AND ')}
         ORDER BY ${DATA} DESC LIMIT 1000`, params);
    } catch (e) {
      return res.status(500).json({ message: 'Erro ao ler emissões: ' + e.message });
    }

    const docs = rows.map((r) => ({
      id: r.id, serie: trim(r.serie), doc: trim(r.doc), cliente: trim(r.cliente), loja: trim(r.loja),
      clienteNome: trim(r.cliente_nome), valor: Number(r.valor || 0), ctribnac: trim(r.ctribnac),
      ambiente: trim(r.ambiente), status: trim(r.status), chave: trim(r.nfse_chave),
      numero: trim(r.nfse_numero), dpsId: trim(r.dps_id), writeback: trim(r.writeback),
      // última falha do writeback (mensagem do Protheus), só enquanto não gravou
      writebackErro: trim(r.writeback) !== 'OK' ? trim(r.wb_erro) : '',
      writebackEm: trim(r.wb_at),
      erros: r.erros || [], temDps: !!r.tem_dps, temNfse: !!r.tem_nfse,
      verificarPortal: trim(r.status) !== 'EMITIDA' && provavelmenteEmitida(r.erros),
      emitidoPor: trim(r.emitido_por),
      emitidoEm: r.emitido_em ? new Date(r.emitido_em).toISOString() : '',
      criadoEm: r.criado_em ? new Date(r.criado_em).toISOString() : ''
    }));

    const kpis = {
      total: docs.length,
      emitidas: docs.filter((d) => d.status === 'EMITIDA').length,
      rejeitadas: docs.filter((d) => d.status === 'REJEITADA').length,
      erros: docs.filter((d) => d.status === 'ERRO').length,
      valorEmitido: +docs.filter((d) => d.status === 'EMITIDA').reduce((s, d) => s + d.valor, 0).toFixed(2)
    };

    return res.json({ periodo: { inicio, fim }, ambiente, kpis, docs });
  }
});
