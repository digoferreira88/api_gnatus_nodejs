"""Ponte entre a intranet (Node) e a carga do Validador Fiscal (web/carga.py, do Diego).

A carga.py entra aqui SEM alteração: ela continua dizendo quais tabelas, campos e filtros ler e
calculando as verificações. Esta ponte só troca as duas pontas dela:
  - a fonte de dados: em vez da API ou do banco, pede as linhas ao Node;
  - a gravação: em vez de escrever em disco, entrega o conteúdo ao Node.

Uma mensagem JSON por linha. Python -> Node (stdout):
  {"op":"ler","tabela":"SB1","campos":["B1_COD",...],"where":"..."|null}
  {"op":"agora"}
  {"op":"arquivo","nome":"status.json|cadastros.json|snapshot.json","conteudo":{...}}
Node -> Python (stdin), em resposta a "ler": {"linhas":[[...],...]} (uma ou mais) e {"fim":true},
ou {"erro":"..."}; em resposta a "agora": {"agora":"aaaa-mm-dd hh:mm:ss"}.
Tudo o que a carga imprime vai para stderr (log). Quem chama: services/validadorFiscal.js.
"""
import datetime as dt
import importlib.util
import json
import os
# subprocess antes do msvcrt de mentira: ele usa a existência do msvcrt para saber se está no Windows.
import subprocess  # noqa: F401
import sys
import types

try:
    import msvcrt  # noqa: F401
except ImportError:
    sys.modules['msvcrt'] = types.ModuleType('msvcrt')  # só a trava de arquivo usa; aqui a trava é do Node

AQUI = os.path.dirname(os.path.abspath(__file__))
ENTRADA = sys.stdin.buffer
SAIDA = os.fdopen(os.dup(sys.stdout.fileno()), 'wb')
sys.stdout = sys.stderr
sys.stderr.reconfigure(encoding='utf-8', errors='replace')


def enviar(msg):
    SAIDA.write(json.dumps(msg, ensure_ascii=False, separators=(',', ':')).encode('utf-8') + b'\n')
    SAIDA.flush()


def receber():
    linha = ENTRADA.readline()
    if not linha:
        raise SystemExit('A intranet encerrou a conversa no meio da carga.')
    return json.loads(linha)


def importar_carga():
    spec = importlib.util.spec_from_file_location('carga', os.path.join(AQUI, 'web', 'carga.py'))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


carga = importar_carga()


class FontePonte:
    nome = 'intranet'

    def __init__(self):
        self.chamadas = 0
        self._agora = None

    def descricao(self):
        return 'banco do Protheus, lido pela intranet (só leitura)'

    def ler(self, spec, progresso=None):
        enviar({'op': 'ler', 'tabela': spec.tabela, 'campos': [c for c, _ in spec.campos], 'where': spec.where})
        self.chamadas += 1
        linhas = []
        while True:
            r = receber()
            if 'erro' in r:
                raise carga.ErroCarga('Não consegui ler %s: %s' % (spec.rotulo, r['erro']))
            if r.get('fim'):
                return linhas
            for valores in r['linhas']:
                linhas.append({c: carga.conv(v, tipo) for (c, tipo), v in zip(spec.campos, valores)})
            if progresso:
                progresso(len(linhas))

    def ler_usuarios(self):
        return None  # quem entra é decidido pela permissão da intranet

    def agora_servidor(self):
        if self._agora is None:
            enviar({'op': 'agora'})
            try:
                self._agora = dt.datetime.strptime(receber()['agora'], '%Y-%m-%d %H:%M:%S')
            except (KeyError, TypeError, ValueError):
                return None
        return self._agora


def main():
    fonte = FontePonte()
    carga.criar_fonte = lambda args: fonte
    carga.gravar_usuarios = lambda f: False
    carga.gravar_json = lambda caminho, obj: enviar(
        {'op': 'arquivo', 'nome': os.path.basename(caminho), 'conteudo': obj})
    return carga.carregar(types.SimpleNamespace(desde='', fonte=fonte.nome))


if __name__ == '__main__':
    sys.exit(main())
