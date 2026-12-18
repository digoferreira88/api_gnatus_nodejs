# Validador Fiscal da Reforma: cálculo

| Arquivo | De quem é |
|---|---|
| `web/carga.py` | Diego. Não editar aqui. |
| `conhecimento/regras.json` | Diego. Não editar aqui. |
| `ponte.py` | Intranet. Liga a `carga.py` ao `services/validadorFiscal.js`. |

**Atualizar com uma versão nova do Diego:** copiar os dois arquivos dele por cima, nos mesmos lugares (a `carga.py`
procura o `regras.json` em `../conhecimento/`), rodar `npm test` e gerar a página de novo no frontend com
`node scripts/gerar-validador-reforma.cjs`.

**Servidor:** precisa de Python 3 (só a biblioteca padrão). Variáveis opcionais no `.env`:

| Variável | Padrão | Para quê |
|---|---|---|
| `VALIDADOR_FISCAL_ATIVO` | `1` | `0` desliga a carga das 06:30 (o botão continua) |
| `VALIDADOR_FISCAL_PYTHON` | `python3` | outro executável do Python |
| `VALIDADOR_FISCAL_DOCKER` | vazio | imagem (ex.: `python:3.12-alpine`) para rodar num contêiner sem rede; útil onde não há Python |
| `VALIDADOR_FISCAL_DIR` | `storage/validador-fiscal` | onde ficam os dados da última carga |
