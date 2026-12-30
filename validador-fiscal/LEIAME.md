# Validador Fiscal da Reforma: cálculo

| Arquivo | De quem é |
|---|---|
| `web/carga.py` | Diego (versão de 30/12/2026), com os ajustes de texto abaixo. |
| `conhecimento/regras.json` | Diego. Não editar aqui. |
| `ponte.py` | Intranet. Liga a `carga.py` ao `services/validadorFiscal.js`. |

**Atualizar com uma versão nova do Diego:** copiar os dois arquivos dele por cima, nos mesmos lugares (a `carga.py`
procura o `regras.json` em `../conhecimento/`), rodar `node --test test/validadorFiscal.test.js`, refazer os ajustes
que o teste acusar, copiar o pacote dele para `docs/fiscal/validador-fiscal/` e gerar a página de novo no frontend
com `node scripts/gerar-validador-reforma.cjs`.

**Diferenças para o arquivo do Diego** (só textos da tela; cada uma tem um teste que falha se a cópia trouxer o original):

1. "%%" aparecendo na tela: `60%%` nas duas linhas da p1 e `80%%` na p7 viram `60%` e `80%`. Os outros `%%` do
   arquivo passam pela formatação do Python e estão certos.
2. Menção à "planilha de correção", que a intranet ainda não tem: na p7, p8, p9 e k9 o texto manda corrigir no cadastro
   do Protheus. Quando a correção por planilha entrar na intranet, voltar aos textos dele e tirar o teste.

**Servidor:** precisa de Python 3 (só a biblioteca padrão). Variáveis opcionais no `.env`:

| Variável | Padrão | Para quê |
|---|---|---|
| `VALIDADOR_FISCAL_ATIVO` | `1` | `0` desliga a carga das 06:30 (o botão continua) |
| `VALIDADOR_FISCAL_PYTHON` | `python3` | outro executável do Python |
| `VALIDADOR_FISCAL_DOCKER` | vazio | imagem (ex.: `python:3.12-alpine`) para rodar num contêiner sem rede; útil onde não há Python |
| `VALIDADOR_FISCAL_DIR` | `storage/validador-fiscal` | onde ficam os dados da última carga |
