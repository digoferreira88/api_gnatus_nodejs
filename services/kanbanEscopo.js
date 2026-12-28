// services/kanbanEscopo.js — o que cada usuário pode ver no Kanban de Pedidos.
//
// Visão completa: permissões 0, 6004 ou 6005 (escopo null).
// Gerente regional: só a 6006. Vê o pedido se a BU é dele E (o cliente é de uma UF
// dele OU a venda é dele). Sem cadastro, não vê nada: na dúvida, nega.
// Cadastro em tab_kanban_regional_usuario (migration 163), pela Gestão de Usuários.

const PERMS_COMPLETAS = [0, 6004, 6005];
const BUS_PADRAO = ['REP', 'FRE', 'COA', 'FSH', 'FEX'];
const UFS = ['AC', 'AL', 'AP', 'AM', 'BA', 'CE', 'DF', 'ES', 'GO', 'MA', 'MT', 'MS', 'MG', 'PA',
  'PB', 'PR', 'PE', 'PI', 'RJ', 'RN', 'RS', 'RO', 'RR', 'SC', 'SP', 'SE', 'TO'];

const trim = (v) => String(v == null ? '' : v).trim();
const deCsv = (v) => trim(v).split(',').map(trim).filter(Boolean);
const invalido = (msg) => Object.assign(new Error(msg), { status: 400 });

function lista(valor, nome) {
  if (valor == null) return [];
  if (!Array.isArray(valor)) throw invalido(`${nome}: envie uma lista.`);
  return [...new Set(valor.map(v => trim(v).toUpperCase()).filter(Boolean))];
}

function normalizarCadastro(body) {
  const b = body || {};
  const ufs = lista(b.ufs, 'UFs');
  const bus = lista(b.bus, 'BUs');
  const vendedores = lista(b.vendedores, 'Vendedores');
  const ufRuim = ufs.find(u => !UFS.includes(u));
  if (ufRuim) throw invalido(`UF inválida: ${ufRuim}.`);
  const codRuim = [...bus, ...vendedores].find(c => !/^[A-Z0-9]{1,6}$/.test(c));
  if (codRuim) throw invalido(`Código inválido: ${codRuim}.`);
  return { ufs, bus, vendedores };
}

// Códigos comparados como texto: vendedor 0100 e 100 são cadastros diferentes.
function dentroDoEscopo({ uf, buCod, vend }, escopo) {
  if (escopo === null) return true;
  return escopo.bus.includes(trim(buCod)) &&
    (escopo.ufs.includes(trim(uf)) || escopo.vendedores.includes(trim(vend)));
}

async function lerCadastro(app, idUser) {
  const r = await app.services.Pg.connectAndQuery(
    `SELECT ufs, bus, vendedores FROM tab_kanban_regional_usuario WHERE id_user = @id`, { id: idUser });
  return r.length ? { ufs: deCsv(r[0].ufs), bus: deCsv(r[0].bus), vendedores: deCsv(r[0].vendedores) } : null;
}

async function escopoDoUsuario(app, idUser) {
  const perms = await app.services.Pg.connectAndQuery(
    `SELECT id_permissao FROM tab_intranet_usr_permissoes WHERE id_user = @id`, { id: idUser });
  if (perms.some(p => PERMS_COMPLETAS.includes(Number(p.id_permissao)))) return null;
  return (await lerCadastro(app, idUser)) || { ufs: [], bus: [], vendedores: [] };
}

module.exports = { BUS_PADRAO, UFS, normalizarCadastro, dentroDoEscopo, lerCadastro, escopoDoUsuario };
