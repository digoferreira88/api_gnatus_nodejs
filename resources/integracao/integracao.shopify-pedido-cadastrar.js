// POST /integracao/shopify/pedidos/:loja/:numero/cadastrar — tenta de novo o cadastro do
// cliente no Protheus (REST /Cliente/incluir do Diego) para um pedido parado em
// `aguardando_cadastro`. Perm 8006 / 0.
//
// Zera as tentativas antes: o ciclo automático desiste depois de 3 falhas, e este
// botão é o "já corrigi o dado, tente outra vez". Com o cadastro automático desligado
// no .env devolve 409: o caminho é cadastrar à mão no Protheus.

const requirePerm = (app) => require('../../middlewares/requirePerm')(app)([8006, 0]);
const Fluxo = require('../../services/shopifyPedidoFluxo');
const Ciclo = require('../../services/shopifyPedidoCiclo');
const ShopifyApi = require('../../services/shopifyApi');
const Auditoria = require('../../services/auditoria');

module.exports = (app) => ({
  verb: 'post',
  route: '/shopify/pedidos/:loja/:numero/cadastrar',
  middlewares: [requirePerm(app)],

  handler: async (req, res) => {
    const { Pg } = app.services;
    const loja = String(req.params.loja || '');
    const numero = parseInt(req.params.numero, 10);
    if (!ShopifyApi.LOJAS.includes(loja)) return res.status(400).json({ message: 'Loja inválida.' });
    if (!Number.isInteger(numero)) return res.status(400).json({ message: 'Número do pedido inválido.' });

    const cfg = Ciclo.config(loja);
    if (!cfg.cadastroAtivo) {
      return res.status(409).json({
        message: 'Cadastro automático desligado: cadastre no Protheus e o pedido segue na próxima leitura.'
      });
    }

    try {
      const p = (await Pg.connectAndQuery(
        `SELECT status FROM tab_shopify_pedido WHERE loja = @loja AND order_number = @n`,
        { loja, n: numero }))[0];
      if (!p) return res.status(404).json({ message: 'Pedido não está na fila.' });
      if (String(p.status).trim() !== 'aguardando_cadastro') {
        return res.status(409).json({ message: `Pedido está "${String(p.status).trim()}", não aguardando cadastro.` });
      }

      await Pg.connectAndQuery(
        `UPDATE tab_shopify_pedido SET cadastro_tentativas = 0, atualizado_em = NOW()
          WHERE loja = @loja AND order_number = @n`, { loja, n: numero });
      const simular = cfg.ativo ? cfg.simular : true;
      const r = await Fluxo.cadastrarPendentes({ Pg }, loja, { numero, simular, origem: 'MANUAL' });
      const d = r.detalhes?.[0] || null;

      Auditoria.registrar(app, {
        modulo: 'Shopify', submodulo: 'Pedido', acao: 'CADASTRAR_CLIENTE',
        severidade: 'INFO', req,
        entidade: 'pedido-loja', entidadeId: `${loja}-${numero}`,
        descricao: `Cadastro do cliente do pedido ${loja.toUpperCase()} #${numero} pedido de novo ao Protheus` +
                   `${simular ? ' (simulação)' : ''}: ${d ? d.resultado + (d.mensagem ? ' — ' + d.mensagem : '') : 'nada a cadastrar'}`,
        meta: { loja, numero, simular, resultado: d }
      });

      return res.json({ ok: true, simular, ...r });
    } catch (err) {
      console.error('Erro shopify/pedidos/cadastrar:', err);
      return res.status(500).json({ message: 'Erro ao cadastrar: ' + err.message });
    }
  }
});
