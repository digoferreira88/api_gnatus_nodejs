// POST /fiscal/nfse/informar-chave
//   { id, chave, emissao? }                          tentativa REJEITADA/ERRO da intranet
//   { serie, doc, cliente, loja, chave, emissao }    nota da Fila, mesmo que nunca tentada
//
// A NFS-e JÁ EXISTE na prefeitura, mas a intranet não sabe: a resposta se perdeu (timeout do
// ADN nacional — 504/"já escriturada"/"chave já compartilhada com o ADN") ou a nota foi
// emitida À MÃO no portal nacional. O fiscal cola a chave de acesso e a data de emissão do
// portal; o registro passa a EMITIDA (sai da Fila, não dá para emitir de novo) e, em produção,
// a chave vai para o Protheus em segundo plano (nfseWriteback.gravarAposEmissao; o botão
// "Reconciliar writeback" segue de reserva).
// NÃO chama a prefeitura — é só consolidação interna. Perm 16001. Audita CRÍTICO.

const requirePerm = (app) => require('../../middlewares/requirePerm')(app)([16001, 0]);
const Auditoria = require('../../services/auditoria');
const { cnpjPrestador, config } = require('../../services/nfseEmissao');
const { analisarChave, analisarEmissao } = require('../../services/nfseChave');
const { buscarNotaServico, buscarMarcaEspelho, ehEspelho } = require('../../services/nfseProtheus');
const { gravarAposEmissao } = require('../../services/nfseWriteback');

const trim = (v) => String(v == null ? '' : v).trim();
const ATIVA = 'Já existe uma emissão ativa para este documento neste ambiente. Recarregue a tela e confira.';

// @por::text — dentro do jsonb_build_object o Postgres não deduz o tipo do parâmetro
// ("could not determine data type of parameter $2"); o cast resolve.
const RETORNO = `jsonb_build_object('ok', true, 'httpStatus', 201, 'reconciliadoManual', true, 'reconciliadoPor', @por::text, 'reconciliadoEm', to_char(NOW(),'YYYY-MM-DD"T"HH24:MI:SSOF'))`;

module.exports = (app) => ({
  verb: 'post',
  route: '/nfse/informar-chave',
  middlewares: [requirePerm(app)],

  handler: async (req, res) => {
    const { Pg, Protheus } = app.services;
    const user = req.user && req.user[0];
    const por = trim(user && (user.EMAIL || user.NOME)) || 'sistema';
    const body = req.body || {};
    const recusar = (http, message) => res.status(http).json({ message });

    const id = parseInt(body.id, 10) || 0;
    let nota = { filial: '01', serie: trim(body.serie), doc: trim(body.doc), cliente: trim(body.cliente), loja: trim(body.loja) };
    if (!id && !(nota.serie && nota.doc && nota.cliente && nota.loja)) {
      return recusar(400, 'Informe a nota (série, número, cliente e loja) ou o id da emissão.');
    }
    const { chave, anoMes, erro } = analisarChave(body.chave, cnpjPrestador());
    if (erro) return recusar(400, erro);
    // Por id a data é opcional (tela antiga aberta): sem ela, vale o dia do registro.
    const emissao = id && !trim(body.emissao) ? { em: null } : analisarEmissao(body.emissao, anoMes);
    if (emissao.erro) return recusar(400, emissao.erro);

    try {
      let ambiente = config().ambienteRotulo;
      let alvo = null;                                   // linha a atualizar; null = nunca tentada
      if (id) {
        alvo = (await Pg.connectAndQuery(
          `SELECT id, filial, serie, doc, cliente, loja, ambiente, status, nfse_chave, cliente_nome, valor
             FROM tab_nfse_emitida WHERE id = @id`, { id }))[0];
        if (!alvo) return recusar(404, 'Registro não encontrado.');
        nota = { filial: trim(alvo.filial), serie: trim(alvo.serie), doc: trim(alvo.doc), cliente: trim(alvo.cliente), loja: trim(alvo.loja) };
        ambiente = trim(alvo.ambiente);
      }

      const tentativas = await Pg.connectAndQuery(
        `SELECT id, status, nfse_chave, cliente_nome, valor FROM tab_nfse_emitida
          WHERE filial=@f AND serie=@s AND doc=@d AND cliente=@cli AND loja=@l AND ambiente=@a
          ORDER BY id DESC`,
        { f: nota.filial, s: nota.serie, d: nota.doc, cli: nota.cliente, l: nota.loja, a: ambiente });
      const emitida = tentativas.find((t) => trim(t.status) === 'EMITIDA');
      if (emitida) return recusar(409, `Este documento já está EMITIDA (chave ${trim(emitida.nfse_chave)}).`);
      if (tentativas.some((t) => trim(t.status) === 'PENDENTE' && t.id !== id)) {
        return recusar(409, 'Este documento está com uma emissão em andamento. Aguarde e recarregue a tela.');
      }
      if (!alvo) alvo = tentativas[0] || null;

      const dup = await Pg.connectAndQuery(
        `SELECT id, serie, doc FROM tab_nfse_emitida WHERE nfse_chave = @c AND id <> @id`, { c: chave, id: alvo ? alvo.id : 0 });
      if (dup.length) return recusar(409, `Esta chave já está registrada na nota ${trim(dup[0].serie)}/${trim(dup[0].doc)}.`);

      // Pela nota: tem de existir no Protheus e não pode ser cópia do Asaas (registrar a chave
      // faria a cópia passar por emissão nossa). Protheus fora do ar = nada é registrado.
      let doErp = null;
      if (!id) {
        const marca = await buscarMarcaEspelho(Protheus, nota);
        if (marca && ehEspelho(marca, false)) {
          return recusar(409, `A nota ${nota.serie}/${nota.doc} é cópia de uma NFS-e emitida fora da intranet (Asaas). Não precisa informar a chave.`);
        }
        doErp = marca && await buscarNotaServico(Protheus, nota);
        if (!doErp) return recusar(404, `Nota ${nota.serie}/${nota.doc} não encontrada no Protheus. Atualize a Fila e tente de novo.`);
      }

      const p = {
        c: chave, por, em: emissao.em,
        nome: (doErp && trim(doErp.tomador.razaoSocial).slice(0, 200)) || null, val: doErp ? doErp.valorServicos : null
      };
      const upd = (await (alvo
        ? Pg.connectAndQuery(`
            UPDATE tab_nfse_emitida
               SET status='EMITIDA', nfse_chave=@c, erros='[]'::jsonb, retorno=${RETORNO},
                   cliente_nome = COALESCE(cliente_nome, @nome),
                   valor = COALESCE(valor, @val),
                   emitido_por = COALESCE(NULLIF(emitido_por,''), @por),
                   emitido_em = COALESCE(@em::timestamptz, emitido_em, NOW()),
                   atualizado_em = NOW()
             WHERE id=@id AND status <> 'EMITIDA'
            RETURNING id, status, nfse_chave, writeback`, { ...p, id: alvo.id })
        : Pg.connectAndQuery(`
            INSERT INTO tab_nfse_emitida
              (filial, serie, doc, cliente, loja, ambiente, cliente_nome, valor, status, nfse_chave, erros, retorno, emitido_por, emitido_em)
            VALUES (@f, @s, @d, @cli, @l, @a, @nome, @val, 'EMITIDA', @c, '[]'::jsonb, ${RETORNO}, @por, @em::timestamptz)
            ON CONFLICT (filial, serie, doc, cliente, loja, ambiente) WHERE status IN ('PENDENTE', 'EMITIDA')
            DO NOTHING
            RETURNING id, status, nfse_chave, writeback`,
            { ...p, f: nota.filial, s: nota.serie, d: nota.doc, cli: nota.cliente, l: nota.loja, a: ambiente })))[0];
      if (!upd) return recusar(409, ATIVA);

      const nome = trim(alvo && alvo.cliente_nome) || p.nome || `${nota.cliente}/${nota.loja}`;
      Auditoria.registrar(app, {
        modulo: 'Fiscal', submodulo: 'NFSe', acao: 'INFORMAR_CHAVE_NFSE', severidade: 'CRITICO', req,
        entidade: 'nfse', entidadeId: `${nota.serie}/${nota.doc}`,
        descricao: `Chave informada manualmente (NFS-e que já existia na prefeitura) para ${nota.serie}/${nota.doc} — ${nome}: ${chave}`,
        antes: { status: alvo ? trim(alvo.status) : 'NAO_EMITIDA', chave: trim(alvo && alvo.nfse_chave) },
        depois: { status: 'EMITIDA', chave, emissao: trim(body.emissao) },
        meta: { id: upd.id, doc: nota.doc, cliente: nota.cliente, loja: nota.loja, ambiente, valor: Number((alvo && alvo.valor) || p.val || 0), chave }
      });

      // Em produção, grava a chave no Protheus em segundo plano (sem await).
      const writebackAuto = ambiente === 'producao';
      if (writebackAuto) gravarAposEmissao(app, upd.id, { por, origem: 'informar-chave' });

      return res.json({ ok: true, id: upd.id, status: trim(upd.status), chave: trim(upd.nfse_chave), writeback: trim(upd.writeback), writebackAuto });
    } catch (err) {
      if ((err && err.code === '23505') || /duplicate key|unique|índice/i.test(err.message || '')) return recusar(409, ATIVA);
      console.error('fiscal/nfse-informar-chave:', err.message);
      return recusar(500, 'Erro ao informar chave: ' + err.message);
    }
  }
});
