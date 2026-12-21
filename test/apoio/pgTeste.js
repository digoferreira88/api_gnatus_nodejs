// Postgres de verdade para os testes de gravação. Só liga com PG_TESTE_DATABASE
// apontando para um banco de nome terminado em "_teste": a suíte normal pula estes
// testes e nunca escreve no banco da intranet. Cada arquivo de teste usa um schema
// próprio (os arquivos rodam em paralelo), recriado do zero.
const fs = require('fs');
const path = require('path');

const banco = process.env.PG_TESTE_DATABASE || '';
const ligado = /_teste$/.test(banco);

async function abrir(schema, migrations) {
  process.env.PG_DATABASE = banco;
  process.env.PGOPTIONS = `-c search_path=${schema}`;
  const Pg = require('../../services/pg');
  await Pg.pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE; CREATE SCHEMA ${schema}`);
  for (const m of migrations) await Pg.pool.query(ler(m));
  return Pg;
}

const ler = (nome) => fs.readFileSync(path.join(__dirname, '../../database/postgres', nome), 'utf8');

module.exports = { ligado, pular: ligado ? false : 'sem PG_TESTE_DATABASE', abrir, ler };
