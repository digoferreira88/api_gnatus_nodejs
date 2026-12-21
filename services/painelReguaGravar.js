// services/painelReguaGravar.js — grava o ciclo dos cards da Gestão à Vista
// (migration 161). As regras do que aconteceu com cada card ficam em
// services/painelRegua.js; aqui só banco.
//
// O estado anterior vem de tab_painel_card_ciclo, não do espelho do painel: se uma
// gravação falhar, a leitura seguinte compara com a última que deu certo e nada se
// perde. Chamado por services/pipefyPainel.js a cada leitura do Pipefy.

const Regua = require('./painelRegua');

const INICIO_PADRAO = '2026-12-01';

async function lerInicio(Pg) {
  const [r] = await Pg.connectAndQuery(`SELECT valor FROM tab_painel_aviso_config WHERE chave = 'reguaInicio'`, {});
  return Regua.inicioDaRegua(/^\d{4}-\d{2}-\d{2}$/.test(r?.valor || '') ? r.valor : INICIO_PADRAO);
}

// Leitura agendada e leitura avulsa (tela de config) podem se cruzar: uma por vez
const emFila = (Pg, fn) => Pg.withTransaction(async (cli) => {
  await cli.query(`SELECT pg_advisory_xact_lock(hashtext('tab_painel_card_ciclo'))`);
  return fn(cli);
});

const COLUNAS = ['pipe_id', 'titulo', 'fase', 'fase_id', 'responsaveis', 'vencimento', 'criado_em', 'situacao', 'atrasado', 'expirado', 'fase_vencida',
  'atrasou_em', 'atrasou_resp', 'expirou_em', 'expirou_resp', 'sumiu_em', 'concluido_em', 'concluido_no_prazo',
  'encerrado_em', 'origem', 'visto_em'];

async function gravarCiclos(cli, ciclos) {
  if (!ciclos.length) return;
  await cli.query(`
    INSERT INTO tab_painel_card_ciclo (card_id, ${COLUNAS.join(', ')})
    SELECT card_id, ${COLUNAS.join(', ')} FROM jsonb_populate_recordset(NULL::tab_painel_card_ciclo, $1::jsonb)
    ON CONFLICT (card_id) DO UPDATE SET ${COLUNAS.map(c => `${c} = EXCLUDED.${c}`).join(', ')}`,
    [JSON.stringify(ciclos)]);
}

async function gravarEventos(cli, eventos) {
  if (!eventos.length) return;
  await cli.query(`
    INSERT INTO tab_painel_card_evento (card_id, pipe_id, tipo, em, de, para, responsaveis)
    SELECT card_id, pipe_id, tipo, em, de, para, responsaveis
      FROM jsonb_populate_recordset(NULL::tab_painel_card_evento, $1::jsonb)`, [JSON.stringify(eventos)]);
}

// Compara os cards abertos recém-lidos do pipe com o que estava gravado.
async function registrarPipe(Pg, { pipeId, lidoEm, cards }) {
  const inicio = await lerInicio(Pg);
  return emFila(Pg, async (cli) => {
    const { rows: anteriores } = await cli.query(
      `SELECT * FROM tab_painel_card_ciclo WHERE (pipe_id = $1 AND situacao = 'ABERTO') OR card_id = ANY($2::text[])`,
      [pipeId, cards.map(c => String(c.id))]);
    const { eventos, ciclos, sumidos } = Regua.compararPipe({ pipeId, lidoEm, inicio, cards, anteriores });
    await gravarCiclos(cli, ciclos);
    await gravarEventos(cli, eventos);
    if (sumidos.length) {
      await cli.query(
        `UPDATE tab_painel_card_ciclo SET sumiu_em = COALESCE(sumiu_em, $2) WHERE card_id = ANY($1::text[])`, [sumidos, lidoEm]);
    }
    return { eventos: eventos.length, sumidos: sumidos.length };
  });
}

// Pergunta ao Pipefy o que houve com quem sumiu. `consultar(ids)` devolve um Map
// id -> { card, erro }; id sem resposta fica para a próxima leitura.
async function confirmarSumidos(Pg, { alvos, em, consultar }) {
  const total = { concluidos: 0, sairam: 0, pendentes: 0 };
  const PENDENTES = `sumiu_em IS NOT NULL AND situacao = 'ABERTO'`;
  const ids = (await Pg.connectAndQuery(`SELECT card_id FROM tab_painel_card_ciclo WHERE ${PENDENTES}`, {})).map(r => r.card_id);
  if (!ids.length) return total;

  const respostas = await consultar(ids);
  const conjunto = new Set(alvos);
  await emFila(Pg, async (cli) => {
    // Relê dentro da fila: outra leitura pode ter reencontrado o card
    const { rows } = await cli.query(`SELECT * FROM tab_painel_card_ciclo WHERE ${PENDENTES} AND card_id = ANY($1::text[])`, [ids]);
    const ciclos = [], eventos = [];
    for (const ciclo of rows) {
      const resposta = respostas.get(ciclo.card_id);
      if (!resposta) { total.pendentes++; continue; }
      const r = Regua.resolverSumido({ ciclo, resposta, alvos: conjunto, em });
      ciclos.push(r.ciclo);
      eventos.push(...r.eventos);
      if (r.ciclo.situacao === 'CONCLUIDO') total.concluidos++;
      else if (r.ciclo.situacao !== 'ABERTO') total.sairam++;
    }
    await gravarCiclos(cli, ciclos);
    await gravarEventos(cli, eventos);
  });
  return total;
}

// Cards já concluídos que a leitura nunca viu abertos (scripts/painel-regua-carga.js).
// Card que já está no ciclo não é tocado. Devolve quantos entraram.
async function registrarConcluidos(Pg, pipeId, cards) {
  const em = new Date();
  const novos = new Map(cards.map(card => [String(card.id), Regua.cicloConcluido({ card, pipeId, em })]));
  return emFila(Pg, async (cli) => {
    const { rows } = await cli.query('SELECT card_id FROM tab_painel_card_ciclo WHERE card_id = ANY($1::text[])', [[...novos.keys()]]);
    rows.forEach(r => novos.delete(r.card_id));
    const lista = [...novos.values()];
    await gravarCiclos(cli, lista.map(n => n.ciclo));
    await gravarEventos(cli, lista.flatMap(n => n.eventos));
    return lista.length;
  });
}

// Pipe desmarcado na config ou apagado do Pipefy: os cards saem da conta.
async function encerrarForaDoPainel(Pg, { alvos, em }) {
  if (!alvos.length) return 0;
  return emFila(Pg, async (cli) => {
    const { rows } = await cli.query(`
      UPDATE tab_painel_card_ciclo SET situacao = 'FORA', sumiu_em = NULL, encerrado_em = $2
       WHERE situacao = 'ABERTO' AND NOT (pipe_id = ANY($1::text[]))
      RETURNING card_id, pipe_id, fase, responsaveis`, [alvos, em]);
    await gravarEventos(cli, rows.map(r => ({
      card_id: r.card_id, pipe_id: r.pipe_id, tipo: 'SAIU', em, de: r.fase, para: 'FORA', responsaveis: r.responsaveis
    })));
    return rows.length;
  });
}

// Fila do dia; a última leitura do dia vence.
async function gravarFoto(Pg, { setorPorUsuario, nomePipe }) {
  const inicio = await lerInicio(Pg);
  return emFila(Pg, async (cli) => {
    const { rows: ciclos } = await cli.query(`
      SELECT pipe_id, responsaveis, atrasado, expirado FROM tab_painel_card_ciclo
       WHERE situacao = 'ABERTO' AND sumiu_em IS NULL AND criado_em >= $1`, [inicio]);
    const linhas = Regua.montarFoto({ ciclos, setorPorUsuario, nomePipe })
      .map(l => ({ ...l, chave: l.chave.slice(0, 160), nome: l.nome.slice(0, 160) }));
    const HOJE = `(NOW() AT TIME ZONE 'America/Sao_Paulo')::date`;
    await cli.query(`DELETE FROM tab_painel_regua_dia WHERE dia = ${HOJE}`);
    await cli.query(`
      INSERT INTO tab_painel_regua_dia (dia, tipo, chave, nome, abertos, no_prazo, atrasados, expirados)
      SELECT ${HOJE}, tipo, chave, nome, abertos, no_prazo, atrasados, expirados
        FROM jsonb_populate_recordset(NULL::tab_painel_regua_dia, $1::jsonb)`, [JSON.stringify(linhas)]);
    return linhas.length;
  });
}

module.exports = { lerInicio, registrarPipe, registrarConcluidos, confirmarSumidos, encerrarForaDoPainel, gravarFoto };
