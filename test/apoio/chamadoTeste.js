// Cenário comum dos testes de chamados de TI: usuários, setores e banco de teste.
const PgTeste = require('./pgTeste');

const MIGRATIONS = ['01-schema.sql', '164-chamados-ti.sql', '165-chamados-tap.sql'];

// ana e bia abrem chamados; rui e lia atendem (1036); max é admin (0); ivo está inativo.
const USUARIOS = [
  { id: 1, nome: 'Ana Souza', email: 'ana@teste.local', matricula: '000101' },
  { id: 2, nome: 'Bia Lima', email: 'bia@teste.local', matricula: '102' },
  { id: 3, nome: 'Rui TI', email: 'rui@teste.local', perm: 1036 },
  { id: 4, nome: 'Lia TI', email: 'lia@teste.local', perm: 1036 },
  { id: 5, nome: 'Max Admin', email: 'max@teste.local', perm: 0 },
  { id: 6, nome: 'Ivo Saiu', email: 'ivo@teste.local', perm: 1036, ativo: false }
];

async function abrir(schema) {
  const Pg = await PgTeste.abrir(schema, MIGRATIONS);
  await Pg.pool.query('ALTER TABLE tab_intranet_usr ADD COLUMN ramal varchar(8)');   // 05-sac-pabx
  // Da 140 só interessa esta tabela: o resto depende das migrations da Universidade.
  await Pg.pool.query(PgTeste.ler('140-universidade-trilhas-cargos.sql')
    .match(/CREATE TABLE IF NOT EXISTS tab_uni_colaborador \([\s\S]*?\n\);/)[0].replace(/\r/g, ''));
  for (const u of USUARIOS) {
    await Pg.pool.query('INSERT INTO tab_intranet_usr (id, nome, email, senha, matricula, ativo) VALUES ($1,$2,$3,$4,$5,$6)',
      [u.id, u.nome, u.email, 'x', u.matricula || null, u.ativo !== false]);
    if (u.perm != null) await Pg.pool.query('INSERT INTO tab_intranet_usr_permissoes (id_user, id_permissao) VALUES ($1,$2)', [u.id, u.perm]);
  }
  const colab = (chave, matricula, nome, setor, userId, ativo = true) => Pg.pool.query(
    'INSERT INTO tab_uni_colaborador (chave, matricula, nome, depto_desc, user_id, ativo) VALUES ($1,$2,$3,$4,$5,$6)',
    [chave, matricula, nome, setor, userId, ativo]);
  await colab('c1', '999', 'Ana Souza', 'FISCAL', 1);
  await colab('c2', '000102', 'Bia Lima', 'RH', null);
  await colab('c3', '777', 'Saiu', 'EXTINTO', null, false);
  await Pg.pool.query(`UPDATE tab_ti_chamado_config SET valor = 'true' WHERE chave = 'liberado'`);
  return Pg;
}

const ator = (id) => { const u = USUARIOS.find(x => x.id === id); return { id, nome: u.nome, atendeTI: u.perm != null }; };

module.exports = { abrir, ator, USUARIOS, pular: PgTeste.pular, ligado: PgTeste.ligado };
