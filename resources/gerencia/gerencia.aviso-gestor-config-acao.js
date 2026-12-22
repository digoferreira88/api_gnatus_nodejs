// POST /gerencia/aviso-gestor/config/salvar   — { ativo?, avisoDia?, avisoHora?, primeiroEnvio?, reguaInicio?, feriados? }
// POST /gerencia/aviso-gestor/config/teste    — { gestorId, telefone, tipo: SEMANAL|FECHAMENTO }
// POST /gerencia/aviso-gestor/config/reenviar — { avisoId }
// Perm 10005. Auditado. O teste monta o aviso real do gestor com os dados de agora,
// envia para o número informado e fica fora de todas as contas.

const requirePerm = (app) => require('../../middlewares/requirePerm')(app)([10005]);
const Auditoria = require('../../services/auditoria');
const Aviso = require('../../services/painelAvisoGravar');
const Suri = require('../../services/suri');
const trim = (v) => String(v == null ? '' : v).trim();
const enviar = (m) => Suri.enviarTemplateId(m);

module.exports = (app) => ({
  verb: 'post',
  route: '/aviso-gestor/config/:acao',
  middlewares: [requirePerm(app)],

  handler: async (req, res) => {
    const { Pg } = app.services;
    const por = trim(req.user && req.user[0] && req.user[0].NOME) || null;
    const acao = trim(req.params.acao);
    const b = req.body || {};
    const auditar = (tipo, descricao, entidadeId = null) => Auditoria.registrar(app, {
      modulo: 'Gerencia', submodulo: 'AvisoGestor', acao: tipo, severidade: 'INFO', req, entidade: 'painel_aviso', entidadeId, descricao
    });

    try {
      if (acao === 'salvar') {
        const r = await Aviso.salvarConfig(Pg, b, por);
        if (!r.ok) return res.status(400).json({ message: r.erro });
        auditar('CONFIG', `Avisos aos gestores: ${Object.keys(b).join(', ')}${'ativo' in b ? ` (ativo = ${b.ativo === true})` : ''}`);
        return res.json({ ok: true, config: r.config });
      }
      if (acao === 'teste') {
        const r = await Aviso.enviarTeste(Pg, { gestorId: b.gestorId, telefone: b.telefone, tipo: trim(b.tipo).toUpperCase(), enviar });
        auditar('TESTE', `Teste do aviso de ${trim(b.gestorId)} para ${trim(b.telefone)}: ${r.ok ? 'enviado' : r.erro}`, trim(b.gestorId));
        return res.status(r.ok || r.link ? 200 : 400).json(r.ok || r.link ? r : { message: r.erro });
      }
      if (acao === 'reenviar') {
        const r = await Aviso.reenviar(Pg, { avisoId: b.avisoId, enviar });
        auditar('REENVIO', `Reenvio do aviso ${b.avisoId}: ${r.ok ? 'enviado' : r.erro}`, String(b.avisoId));
        return res.status(r.ok ? 200 : 400).json(r.ok ? r : { message: r.erro });
      }
      return res.status(400).json({ message: 'Ação deve ser salvar, teste ou reenviar.' });
    } catch (err) {
      console.error('gerencia/aviso-gestor-config-acao:', err);
      return res.status(500).json({ message: 'Erro: ' + err.message });
    }
  }
});
