"""
Carga do Validador Fiscal da Reforma Tributaria (so leitura).

Le o Protheus pela API padrao de leitura do framework
(GET /api/framework/v1/genericQuery), calcula as verificacoes e grava o retrato em
%LOCALAPPDATA%\\ValidadorFiscal\\snapshot.json, fora do repositorio (sao dados de producao).

Uso (na pasta Rdmake):
  python Fiscal\\ValidadorFiscal\\web\\carga.py                  carga completa pela API padrao
  python Fiscal\\ValidadorFiscal\\web\\carga.py --sondar         uma chamada de teste por rota (formato da resposta)
  python Fiscal\\ValidadorFiscal\\web\\carga.py --fonte banco    contingencia: le pelo scripts\\dbq.ps1 (so leitura)
  python Fiscal\\ValidadorFiscal\\web\\carga.py --chave PRODUCAO usa PROTHEUS_PRODUCAO_USER/PASSWORD do .env
  python Fiscal\\ValidadorFiscal\\web\\carga.py --usuarios --fonte banco   so a lista de usuarios e grupos (login)

A credencial sai do .env da raiz do Rdmake (PROTHEUS_<CHAVE>_USER / _PASSWORD) e nunca e impressa.
Se a carga falhar, o retrato anterior fica intacto: a tela nunca e zerada por erro.
"""
import argparse
import base64
import ctypes
import datetime as dt
import email.utils
import json
import msvcrt
import os
import re
import subprocess
import sys
import tempfile
import time
import traceback
import unicodedata
import urllib.error
import urllib.parse
import urllib.request
from collections import defaultdict

AQUI = os.path.dirname(os.path.abspath(__file__))
RAIZ = os.path.abspath(os.path.join(AQUI, '..', '..', '..'))
DADOS = os.path.join(os.environ.get('LOCALAPPDATA') or AQUI, 'ValidadorFiscal')
ARQ_RETRATO = os.path.join(DADOS, 'snapshot.json')
ARQ_STATUS = os.path.join(DADOS, 'status.json')
ARQ_CADASTROS = os.path.join(DADOS, 'cadastros.json')
ARQ_USUARIOS = os.path.join(DADOS, 'usuarios.json')
ARQ_TRAVA = os.path.join(DADOS, 'carga.lock')
# base de conhecimento da reforma (versionada no repositorio): aliquotas, CFOPs sem fornecimento, cClassTrib
ARQ_CONHECIMENTO = os.path.join(AQUI, '..', 'conhecimento', 'regras.json')
ROTA_QUERY = 'api/framework/v1/genericQuery'
ROTA_LIST = 'api/framework/v1/genericList'
VERSAO = 2  # 2: codigo e loja como estao no banco. A planilha de correcao recusa cadastros da 1
BRT = dt.timezone(dt.timedelta(hours=-3))


class ErroCarga(Exception):
    pass


# --------------------------------------------------------------------------------------------
# Configuracao e credencial
# --------------------------------------------------------------------------------------------
def ler_env():
    caminho = os.path.join(RAIZ, '.env')
    kv = {}
    if not os.path.exists(caminho):
        raise ErroCarga('Não achei o .env na raiz do Rdmake (%s).' % caminho)
    with open(caminho, encoding='utf-8', errors='replace') as fh:
        for linha in fh:
            t = linha.strip()
            if not t or t.startswith('#') or '=' not in t:
                continue
            k, v = t.split('=', 1)
            k = k.strip()
            v = v.strip()
            if len(v) >= 2 and v[0] == v[-1] and v[0] in '"\'':
                v = v[1:-1]
            elif 'PASSWORD' not in k and ' #' in v:
                v = v.split(' #', 1)[0].strip()
            if k not in kv:  # primeira ocorrencia vence (mesma regra do dbq.ps1)
                kv[k] = v
    return kv


# --------------------------------------------------------------------------------------------
# Tabelas lidas (uma tabela por chamada; as juncoes sao feitas aqui)
# --------------------------------------------------------------------------------------------
class Tabela:
    def __init__(self, chave, tabela, rotulo, campos, where=None, opcional=False):
        self.chave = chave
        self.tabela = tabela
        self.rotulo = rotulo
        self.campos = campos  # [(campo, tipo)] tipo: C texto, K codigo (chave de registro), N numero, D data aaaammdd
        self.where = where
        self.opcional = opcional  # se a leitura falhar, a carga segue e a verificacao diz que nao leu


def especificacoes(desde, desde_fin):
    C, N, D, K = 'C', 'N', 'D', 'K'
    return [
        Tabela('SB1', 'SB1', 'Produtos', [('B1_COD', K), ('B1_DESC', C), ('B1_TIPO', C), ('B1_POSIPI', C),
                                         ('B1_ORIGEM', C), ('B1_CODISS', C), ('B1_GRTRIB', C), ('B1_CODGTIN', C),
                                         ('B1_TRIBMUN', C), ('B1_MSBLQL', C)]),
        Tabela('SB5', 'SB5', 'Complemento do produto (NBS)', [('B5_COD', K), ('B5_NBS', C)], "B5_NBS<>' '"),
        Tabela('SA1', 'SA1', 'Clientes', [('A1_FILIAL', C), ('A1_COD', K), ('A1_LOJA', K), ('A1_NOME', C), ('A1_PESSOA', C),
                                         ('A1_CGC', C), ('A1_EST', C), ('A1_COD_MUN', C), ('A1_CONTRIB', C),
                                         ('A1_INSCR', C), ('A1_TIPO', C), ('A1_SUFRAMA', C), ('A1_PAIS', C),
                                         ('A1_CODPAIS', C), ('A1_TPESSOA', C), ('A1_INSCRUR', C), ('A1_CALCSUF', C),
                                         ('A1_MSBLQL', C)]),
        Tabela('AI0', 'AI0', 'Complemento do cliente', [('AI0_CODCLI', K), ('AI0_LOJA', K), ('AI0_ENTGOV', C)]),
        Tabela('SA2', 'SA2', 'Fornecedores', [('A2_FILIAL', C), ('A2_COD', K), ('A2_LOJA', K), ('A2_NOME', C), ('A2_TIPO', C),
                                             ('A2_CGC', C), ('A2_EST', C), ('A2_COD_MUN', C), ('A2_SIMPNAC', C),
                                             ('A2_CONTRIB', C), ('A2_INDRUR', C), ('A2_PAIS', C), ('A2_CODPAIS', C),
                                             ('A2_INSCR', C), ('A2_DEDBSPC', C), ('A2_MSBLQL', C)]),
        Tabela('CC2', 'CC2', 'Municípios', [('CC2_EST', C), ('CC2_CODMUN', C), ('CC2_MUN', C)]),
        Tabela('EL0', 'EL0', 'Tabela NBS', [('EL0_COD', C)]),
        Tabela('SYD', 'SYD', 'Tabela de NCM', [('YD_TEC', C), ('YD_ALADCBS', N), ('YD_ALADIBS', N), ('YD_ALRBCBS', N),
                                               ('YD_ALRBIBS', N), ('YD_ALRDCBS', N), ('YD_ALRDIBS', N)]),
        Tabela('SF7', 'SF7', 'Exceções fiscais', [('F7_GRTRIB', C)]),
        Tabela('SC5_GOV', 'SC5', 'Pedidos com operação governamental', [('C5_FILIAL', C), ('C5_NUM', C),
                                                                        ('C5_GOVOPER', C)],
               "C5_EMISSAO>='%s' AND C5_GOVOPER<>' '" % desde),
        Tabela('SF4', 'SF4', 'TES', [('F4_FILIAL', C), ('F4_CODIGO', C), ('F4_TEXTO', C), ('F4_TIPO', C), ('F4_CF', C),
                                    ('F4_CREDICM', C), ('F4_CREDIPI', C), ('F4_PISCOF', C), ('F4_PISCRED', C),
                                    ('F4_CSTPIS', C), ('F4_CSTCOF', C), ('F4_CTIPI', C), ('F4_MSBLQL', C)]),
        Tabela('SD2', 'SD2', 'Itens das notas de saída',
               [('D2_FILIAL', C), ('D2_DOC', C), ('D2_SERIE', C), ('D2_ITEM', C), ('D2_COD', K), ('D2_CLIENTE', K),
                ('D2_LOJA', K), ('D2_EMISSAO', D), ('D2_CF', C), ('D2_TES', C), ('D2_TOTAL', N), ('D2_VALICM', N),
                ('D2_DIFAL', N), ('D2_VFCPDIF', N), ('D2_PEDIDO', C), ('D2_EST', C), ('D2_IDTRIB', C),
                ('D2_PICM', N), ('D2_BASEICM', N), ('D2_VALIPI', N), ('D2_CLASFIS', C), ('D2_VALIMP5', N),
                ('D2_VALIMP6', N)],
               "D2_EMISSAO>='%s' AND D2_TIPO='N'" % desde),
        Tabela('SD1', 'SD1', 'Itens das notas de entrada',
               [('D1_FILIAL', C), ('D1_DOC', C), ('D1_SERIE', C), ('D1_ITEM', C), ('D1_FORNECE', K), ('D1_LOJA', K),
                ('D1_COD', K), ('D1_TES', C), ('D1_CF', C), ('D1_TOTAL', N), ('D1_VALICM', N), ('D1_VALIPI', N),
                ('D1_DTDIGIT', D), ('D1_IDTRIB', C), ('D1_CLASFIS', C), ('D1_BASIMP5', N), ('D1_VALIMP5', N),
                ('D1_VALIMP6', N), ('D1_ALQIMP5', N), ('D1_ALQIMP6', N), ('D1_VALFRE', N), ('D1_SEGURO', N),
                ('D1_DESPESA', N)],
               "D1_DTDIGIT>='%s' AND D1_TIPO='N'" % desde),
        Tabela('SF2', 'SF2', 'Notas de saída',
               [('F2_FILIAL', C), ('F2_DOC', C), ('F2_SERIE', C), ('F2_PREFIXO', C), ('F2_DUPL', C),
                ('F2_CLIENTE', K), ('F2_LOJA', K), ('F2_EMISSAO', D), ('F2_VALFAT', N), ('F2_VALBRUT', N)],
               "F2_EMISSAO>='%s' AND F2_TIPO='N'" % desde),
        Tabela('SF1', 'SF1', 'Notas de entrada',
               [('F1_FILIAL', C), ('F1_DOC', C), ('F1_SERIE', C), ('F1_PREFIXO', C), ('F1_DUPL', C),
                ('F1_FORNECE', K), ('F1_LOJA', K), ('F1_DTDIGIT', D), ('F1_VALBRUT', N)],
               "F1_DTDIGIT>='%s' AND F1_TIPO='N'" % desde),
        Tabela('SE1', 'SE1', 'Títulos a receber',
               [('E1_FILIAL', C), ('E1_PREFIXO', C), ('E1_NUM', C), ('E1_PARCELA', C), ('E1_TIPO', C),
                ('E1_CLIENTE', K), ('E1_LOJA', K), ('E1_VALOR', N)],
               "E1_EMISSAO>='%s'" % desde_fin),
        Tabela('SE2', 'SE2', 'Títulos a pagar',
               [('E2_FILIAL', C), ('E2_PREFIXO', C), ('E2_NUM', C), ('E2_PARCELA', C), ('E2_TIPO', C),
                ('E2_FORNECE', K), ('E2_LOJA', K), ('E2_VALOR', N), ('E2_SALDO', N), ('E2_BAIXA', D),
                ('E2_EMISSAO', D), ('E2_VENCREA', D), ('E2_ORIGEM', C)],
               "E2_EMISSAO>='%s'" % desde_fin),
        Tabela('SF6', 'SF6', 'Guias de recolhimento (GNRE)',
               [('F6_FILIAL', C), ('F6_NUMERO', C), ('F6_EST', C), ('F6_VALOR', N), ('F6_DTARREC', D),
                ('F6_DOC', C)],
               "F6_DTARREC>='%s' AND F6_NUMERO LIKE 'ICM%%'" % desde),
        Tabela('F2E', 'F2E', 'Tributos do Configurador', [('F2E_TRIB', C), ('F2E_DESC', C)]),
        Tabela('F2B', 'F2B', 'Regras tributárias',
               [('F2B_FILIAL', C), ('F2B_REGRA', C), ('F2B_DESC', C), ('F2B_TRIB', C), ('F2B_VIGINI', D),
                ('F2B_VIGFIM', D), ('F2B_STATUS', C), ('F2B_PERFOP', C), ('F2B_PERFPR', C), ('F2B_PERFPA', C),
                ('F2B_PEROD', C), ('F2B_RALIQ', C), ('F2B_CODESC', C)]),
        Tabela('CJ2', 'CJ2', 'Escrituração das regras', [('CJ2_CODIGO', C), ('CJ2_CSTCCT', C), ('CJ2_CST', C)]),
        Tabela('F28', 'F28', 'Alíquotas das regras', [('F28_CODIGO', C), ('F28_ALIQ', N)]),
        Tabela('F22', 'F22', 'Perfis de participante (TODOS)', [('F22_CODIGO', C), ('F22_TPPART', C),
                                                               ('F22_CLIFOR', C)], "F22_CLIFOR LIKE 'TODOS%'"),
        Tabela('F23', 'F23', 'Perfis de operação (CFOP)', [('F23_CODIGO', C), ('F23_CFOP', C)]),
        Tabela('F24', 'F24', 'Perfis de produto (TODOS)', [('F24_CODIGO', C), ('F24_CDPROD', K)],
               "F24_CDPROD LIKE 'TODOS%'"),
        Tabela('CKB', 'CKB', 'Classificação tributária', [('CKB_CSTCCT', C), ('CKB_NOMECC', C), ('CKB_DTINI', D),
                                                            ('CKB_DTFIM', D)]),
        Tabela('SX6', 'SX6', 'Parâmetros da reforma', [('X6_FIL', C), ('X6_VAR', C), ('X6_CONTEUD', C)],
               "X6_VAR IN (%s)" % ','.join("'%s'" % v for v in PARAM_REFORMA), opcional=True),
        Tabela('SX2', 'SX2', 'Compartilhamento das tabelas de perfis', [('X2_CHAVE', C), ('X2_MODO', C), ('X2_MODOUN', C),
                                                                       ('X2_MODOEMP', C)],
               "X2_CHAVE IN (%s)" % ','.join("'%s'" % v for v in TAB_PERFIS), opcional=True),
        Tabela('CT1_TRIB', 'CT1', 'Contas contábeis de tributos', [('CT1_CONTA', C), ('CT1_DESC01', C), ('CT1_CLASSE', C),
                                                                   ('CT1_BLOQ', C)],
               "CT1_DESC01 LIKE '%IBS%' OR CT1_DESC01 LIKE '%CBS%' OR CT1_DESC01 LIKE '%PIS%' "
               "OR CT1_DESC01 LIKE '%COFINS%'", opcional=True),
        Tabela('CT5_TRIB', 'CT5', 'Lançamentos padrão de IBS e CBS', [('CT5_LANPAD', C), ('CT5_SEQUEN', C), ('CT5_DESC', C)],
               "CT5_VLR01 LIKE '%IBS%' OR CT5_VLR01 LIKE '%CBS%' OR CT5_DESC LIKE '%IBS%' OR CT5_DESC LIKE '%CBS%'",
               opcional=True),
    ]


def especificacoes_f2d(cod_cbs, cod_ibs, cod_todos):
    """Le so o necessario da F2D (249 mil linhas): os itens zerados (k5) e os valores (k6)."""
    def lista(cods):
        return ','.join("'%s'" % c for c in sorted(cods))
    return [
        Tabela('F2D_ZERO', 'F2D', 'IBS e CBS zerados por item',
               [('F2D_FILIAL', 'C'), ('F2D_TRIB', 'C'), ('F2D_IDREL', 'C')],
               "F2D_TABELA='SD2' AND F2D_TRIB IN (%s) AND F2D_VALOR=0" % lista(cod_cbs | cod_ibs)),
        Tabela('F2D_APUR', 'F2D', 'Apuração-teste de IBS e CBS',
               [('F2D_TABELA', 'C'), ('F2D_TRIB', 'C'), ('F2D_VALOR', 'N')],
               "F2D_TABELA IN ('SD1','SD2') AND F2D_TRIB IN (%s) AND F2D_VALOR<>0" % lista(cod_todos)),
        Tabela('F2D_CBS', 'F2D', 'CBS calculada por item de saída',
               [('F2D_FILIAL', 'C'), ('F2D_IDREL', 'C'), ('F2D_VALOR', 'N'), ('F2D_BASE', 'N')],
               "F2D_TABELA='SD2' AND F2D_TRIB IN (%s) AND F2D_VALOR>0" % lista(cod_cbs)),
    ]


# --------------------------------------------------------------------------------------------
# Conversao de valores (a API e o banco devolvem formatos diferentes)
# --------------------------------------------------------------------------------------------
def conv(valor, tipo):
    if tipo == 'K':  # chave de registro: so sai o preenchimento da direita. ' 012635' e '012635' sao dois produtos
        return '' if valor is None else str(valor).rstrip(' ')
    if tipo == 'N':
        if valor in (None, ''):
            return 0.0
        if isinstance(valor, (int, float)):
            return float(valor)
        s = str(valor).strip()
        try:
            return float(s)
        except ValueError:
            return float(s.replace('.', '').replace(',', '.'))
    s = '' if valor is None else str(valor).strip()
    if tipo == 'D':
        if re.match(r'^\d{4}-\d{2}-\d{2}', s):
            return s[:10].replace('-', '')
        if re.match(r'^\d{2}/\d{2}/\d{4}', s):
            return s[6:10] + s[3:5] + s[0:2]
        if re.match(r'^\d{8}', s):
            return s[:8]
        return ''
    return s


# --------------------------------------------------------------------------------------------
# Fonte 1: API padrao do Protheus (genericQuery)
# --------------------------------------------------------------------------------------------
class FonteApi:
    nome = 'api'

    def __init__(self, base, usuario, senha, tenant, page_size, timeout):
        self.base = base.rstrip('/')
        basic = base64.b64encode(('%s:%s' % (usuario, senha)).encode('utf-8')).decode('ascii')
        self.cab = {'Authorization': 'Basic ' + basic, 'tenantId': tenant, 'Accept': 'application/json'}
        self.page_size = page_size
        self.timeout = timeout
        self.chamadas = 0
        self.data_servidor = None

    def descricao(self):
        return 'API padrão do Protheus (GET /%s)' % ROTA_QUERY

    def ler_usuarios(self):
        # Grupos de usuarios pela API padrao ainda nao provados: o login segue com o ultimo usuarios.json.
        return None

    def get(self, rota, params):
        url = '%s/%s?%s' % (self.base, rota, urllib.parse.urlencode(params))
        ultimo = ''
        for tentativa in range(3):
            req = urllib.request.Request(url, headers=self.cab)
            try:
                with urllib.request.urlopen(req, timeout=self.timeout) as r:
                    corpo = r.read()
                    if self.data_servidor is None:
                        self.data_servidor = r.headers.get('Date')
                    self.chamadas += 1
                    return self._json(corpo)
            except urllib.error.HTTPError as e:
                texto = self._texto(e.read())
                if e.code == 401:
                    raise ErroCarga('O REST recusou o usuário e a senha (HTTP 401). Atualize a senha da chave '
                                    'usada no .env (PROTHEUS_<CHAVE>_PASSWORD) ou rode com --chave <outra>.')
                if e.code == 403:
                    raise ErroCarga('O usuário do .env não tem acesso a %s (HTTP 403): %s' % (rota, texto[:300]))
                if e.code == 404:
                    raise ErroCarga('A rota /%s não existe neste REST (HTTP 404). Rode com --sondar.' % rota)
                if e.code < 500:
                    raise ErroCarga('HTTP %s em /%s: %s' % (e.code, rota, texto[:400]))
                ultimo = 'HTTP %s: %s' % (e.code, texto[:300])
            except (urllib.error.URLError, TimeoutError, ConnectionError, OSError) as e:
                ultimo = str(e)
            time.sleep(3 * (tentativa + 1))
        raise ErroCarga('O REST não respondeu depois de 3 tentativas (/%s): %s' % (rota, ultimo))

    @staticmethod
    def _texto(b):
        for enc in ('utf-8', 'cp1252'):
            try:
                return b.decode(enc)
            except UnicodeDecodeError:
                pass
        return b.decode('latin-1')

    def _json(self, b):
        return json.loads(self._texto(b))

    def ler(self, spec, progresso=None):
        linhas = []
        pagina = 1
        while True:
            params = {'tables': spec.tabela, 'fields': ','.join(c for c, _ in spec.campos),
                      'filialFilter': 'false', 'deletedFilter': 'true', 'page': pagina, 'pageSize': self.page_size}
            if spec.where:
                params['where'] = spec.where
            j = self.get(ROTA_QUERY, params)
            if not isinstance(j, dict) or 'items' not in j:
                raise ErroCarga('Resposta inesperada de /%s para %s: %s' % (ROTA_QUERY, spec.tabela, str(j)[:300]))
            lote = j.get('items') or []
            for item in lote:
                linhas.append(self._normalizar(item, spec))
            if progresso:
                progresso(len(linhas))
            if not j.get('hasNext') or not lote:
                break
            pagina += 1
            if pagina > 5000:
                raise ErroCarga('Paginação de %s passou de 5000 páginas; abortei.' % spec.tabela)
        return linhas

    @staticmethod
    def _normalizar(item, spec):
        up = {str(k).upper(): v for k, v in item.items()}
        linha = {}
        for campo, tipo in spec.campos:
            if campo not in up:
                raise ErroCarga('A resposta de %s não trouxe o campo %s. Campos recebidos: %s'
                                % (spec.tabela, campo, ', '.join(sorted(up))[:300]))
            linha[campo] = conv(up[campo], tipo)
        return linha

    def agora_servidor(self):
        if self.data_servidor:
            try:
                return email.utils.parsedate_to_datetime(self.data_servidor).astimezone(BRT).replace(tzinfo=None)
            except (TypeError, ValueError):
                pass
        return None


# --------------------------------------------------------------------------------------------
# Fonte 2 (contingencia): banco pelo scripts\dbq.ps1, que so le e guarda a credencial do SQL
# --------------------------------------------------------------------------------------------
class FonteBanco:
    nome = 'banco'

    def __init__(self):
        self.dbq = os.path.join(RAIZ, 'scripts', 'dbq.ps1')
        self.chamadas = 0
        self.oem = 'cp%d' % ctypes.windll.kernel32.GetOEMCP()
        self._agora = None

    def descricao(self):
        return 'banco de produção pelo scripts\\dbq.ps1 (contingência, só leitura)'

    def _rodar(self, sql):
        fd, caminho = tempfile.mkstemp(suffix='.sql', prefix='vf_')
        try:
            with os.fdopen(fd, 'w', encoding='ascii') as fh:
                fh.write('SET NOCOUNT ON;\n' + sql + '\n')
            p = subprocess.run(['powershell', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', self.dbq,
                                '-File', caminho], capture_output=True, creationflags=0x08000000)
        finally:
            os.remove(caminho)
        self.chamadas += 1
        saida = p.stdout.decode(self.oem, errors='replace')
        if p.returncode != 0:
            erro = (p.stderr.decode(self.oem, errors='replace') + saida).strip()
            raise ErroCarga('O dbq.ps1 falhou (código %s): %s' % (p.returncode, erro[-400:]))
        return saida

    def ler(self, spec, progresso=None):
        cols = []
        for campo, tipo in spec.campos:
            if tipo == 'N':
                cols.append(campo)
            else:
                cols.append("REPLACE(REPLACE(REPLACE(RTRIM(%s),'|','/'),CHAR(13),' '),CHAR(10),' ') %s"
                            % (campo, campo))
        sql = "SELECT %s FROM %s010 WITH (NOLOCK) WHERE D_E_L_E_T_=' '" % (', '.join(cols), spec.tabela)
        if spec.where:
            sql += ' AND (%s)' % spec.where
        linhas_txt = self._rodar(sql + ';').splitlines()
        if len(linhas_txt) < 2:
            raise ErroCarga('Saída vazia do banco para %s.' % spec.tabela)
        cab = linhas_txt[0].split('|')
        esperado = [c for c, _ in spec.campos]
        if cab != esperado:
            raise ErroCarga('Cabeçalho inesperado em %s: %s' % (spec.tabela, linhas_txt[0][:200]))
        linhas = []
        for t in linhas_txt[2:]:
            if not t:
                continue
            partes = t.split('|')
            if len(partes) != len(esperado):
                raise ErroCarga('Linha com %d colunas em %s (esperava %d): %s'
                                % (len(partes), spec.tabela, len(esperado), t[:200]))
            linhas.append({c: conv(v, tipo) for (c, tipo), v in zip(spec.campos, partes)})
        if progresso:
            progresso(len(linhas))
        return linhas

    def ler_usuarios(self):
        """Usuarios ativos do Protheus com os grupos (para o login da tela). So leitura."""
        sql = ("SELECT RTRIM(U.USR_CODIGO) LOGIN, REPLACE(RTRIM(U.USR_NOME),'|','/') NOME, "
               "RTRIM(ISNULL(G.GR__ID,'')) GID, REPLACE(RTRIM(ISNULL(G.GR__NOME,'')),'|','/') GNOME "
               "FROM SYS_USR U WITH (NOLOCK) "
               "LEFT JOIN SYS_USR_GROUPS UG WITH (NOLOCK) ON UG.USR_ID=U.USR_ID AND UG.D_E_L_E_T_=' ' "
               "LEFT JOIN SYS_GRP_GROUP G WITH (NOLOCK) ON G.GR__ID=UG.USR_GRUPO AND G.D_E_L_E_T_=' ' "
               "WHERE U.D_E_L_E_T_=' ' AND U.USR_MSBLQL<>'1';")
        linhas = self._rodar(sql).splitlines()
        if len(linhas) < 2 or linhas[0].split('|') != ['LOGIN', 'NOME', 'GID', 'GNOME']:
            raise ErroCarga('Cabeçalho inesperado na leitura dos usuários.')
        us = {}
        for t in linhas[2:]:
            p = t.split('|')
            if len(p) != 4 or not p[0].strip():
                continue
            u = us.setdefault(p[0].strip().upper(), {'login': p[0].strip(), 'nome': p[1].strip(), 'grupos': []})
            if p[2].strip():
                u['grupos'].append([p[2].strip(), p[3].strip()])
        if not us:
            raise ErroCarga('Nenhum usuário ativo lido.')
        return us

    def agora_servidor(self):
        if self._agora is None:
            txt = self._rodar("SELECT CONVERT(varchar(19), GETDATE(), 120) AGORA;").splitlines()
            try:
                self._agora = dt.datetime.strptime(txt[2].strip(), '%Y-%m-%d %H:%M:%S')
            except (IndexError, ValueError):
                self._agora = None
        return self._agora


# --------------------------------------------------------------------------------------------
# Rotulos
# --------------------------------------------------------------------------------------------
TIPO_PROD = {'AI': 'Ativo imobilizado', 'DE': 'Despesas', 'EM': 'Embalagem', 'GN': 'Genérico',
             'MA': 'Material auxiliar', 'MC': 'Material de consumo', 'MO': 'Mão de obra', 'MP': 'Matéria-prima',
             'MR': 'Revenda', 'PA': 'Produto acabado', 'PI': 'Intermediário', 'SM': 'Sementes', 'SV': 'Serviço'}
TIPO_CLI = {'F': 'Consumidor final', 'L': 'Produtor rural', 'R': 'Revenda', 'S': 'Solidário', 'X': 'Exportação'}
PISCRED = {'1': 'Credita', '2': 'Debita', '3': 'Não calcula', '4': 'Calcula', '5': 'Exclusão de base'}
PESSOA = {'F': 'Física', 'J': 'Jurídica', 'X': 'Outros'}
ORIGEM = {'0': '0 Nacional', '1': '1 Estrangeira, importação direta', '2': '2 Estrangeira, mercado interno',
          '3': '3 Nacional, importado acima de 40%', '4': '4 Nacional, processo produtivo básico',
          '5': '5 Nacional, importado até 40%', '6': '6 Estrangeira direta, sem similar',
          '7': '7 Estrangeira interna, sem similar', '8': '8 Nacional, importado acima de 70%'}
SIMNAO = {'1': 'Sim', '2': 'Não'}
# A2_DEDBSPC: o que o Protheus tira da base do credito de PIS/COFINS na compra
DEDBSPC = {'1': 'Legado (parâmetro)', '2': 'ICMS e IPI', '3': 'ICMS', '4': 'IPI', '5': 'Nenhum', '6': 'Soma IPI'}
CALCSUF = {'S': 'Sim', 'N': 'Não', 'I': 'Só ICMS'}
PROD_RURAL = {'0': 'Não', '1': 'Segurado especial', '2': 'Segurado especial (PAA)', '3': 'Entidade (PAA)'}
STATUS_REGRA = {'1': 'Em teste', '2': 'Aprovada'}
TRIB_NOME = {'CBSFED': 'CBS', 'IBSEST': 'IBS estadual', 'IBSMUN': 'IBS municipal'}
# parametros da reforma conferidos na SX6 (o que cada um faz esta em conhecimento/protheus-reforma.md, secao 4)
PARAM_REFORMA = ('MV_RTC55', 'MV_CSTGXML', 'MV_DESPICO', 'MV_2500240', 'MV_250024D')
# tabelas de perfis do Configurador que a TOTVS manda manter com o mesmo compartilhamento
TAB_PERFIS = ('F20', 'F21', 'F23', 'F24', 'F25', 'F26', 'CIO', 'CKJ', 'CKK')
NCM_SAUDE = ('9018', '9019', '9021', '9022', '8419', '9402')
INSUMO = ('MP', 'ME', 'EM', 'PI')
# Zona Franca de Manaus e Areas de Livre Comercio: (UF, codigo do municipio na CC2) -> nome
# Lista da NT 2025.002-RTC v1.61, regra UB66a-20 (conhecimento/regras.json, zfm_alc_municipios_ibge), mais
# Presidente Figueiredo, que esta na isencao de ICMS de hoje (Conv. ICMS 49/94, RICMS-SP Anexo I art. 84) e fora da NT
ZONA_FRANCA = {('AM', '02603'): 'Manaus', ('AM', '01902'): 'Itacoatiara',
               ('AM', '03569'): 'Rio Preto da Eva', ('AM', '03536'): 'Presidente Figueiredo',
               ('AM', '04062'): 'Tabatinga', ('RO', '00106'): 'Guajará-Mirim',
               ('RR', '00100'): 'Boa Vista', ('RR', '00159'): 'Bonfim', ('AP', '00303'): 'Macapá',
               ('AP', '00600'): 'Santana', ('AC', '00104'): 'Brasiléia', ('AC', '00252'): 'Epitaciolândia',
               ('AC', '00203'): 'Cruzeiro do Sul'}
ENTE_GOV = {'1': 'União', '2': 'Estado', '3': 'Distrito Federal', '4': 'Município', '5': 'Consórcio público',
            '6': 'Comitê Gestor do IBS'}
# Nome que indica orgao publico (so um indicio: o Fiscal confirma)
GOV_INICIO = re.compile(r'^(PREFEITURA|MUNICIPIO D[AEO] |CAMARA MUNICIPAL|FUNDO (MUNICIPAL|ESTADUAL|NACIONAL)|'
                        r'FUNDACAO (MUNICIPAL|ESTADUAL)|SECRETARIA|GOVERNO D[AEO] |ESTADO D[AEO] |'
                        r'UNIVERSIDADE (FEDERAL|ESTADUAL)|INSTITUTO FEDERAL|CONSORCIO (INTERMUNICIPAL|PUBLICO)|'
                        r'HOSPITAL MUNICIPAL|TRIBUNAL|MINISTERIO|COMANDO D[AEO] |POLICIA MILITAR|AUTARQUIA)')
GOV_MEIO = re.compile(r'(SECRETARIA (MUNICIPAL|ESTADUAL|DE ESTADO)|COMANDO D[AO] (EXERCITO|MARINHA|AERONAUTICA)|'
                      r'POLICIA MILITAR|CORPO DE BOMBEIROS|TRIBUNAL DE|FUNDO MUNICIPAL DE SAUDE)')
EMPRESA = re.compile(r'\b(LTDA|EIRELI|S/?A|ME|EPP|MEI|CIA)\b')


def data_br(d):
    return '%s/%s/%s' % (d[6:8], d[4:6], d[0:4]) if len(d) == 8 else ''


def mil(n):
    return '{:,}'.format(int(n)).replace(',', '.')


def ncm_fmt(n):
    return '%s.%s.%s' % (n[:4], n[4:6], n[6:8]) if len(n) == 8 else (n or 'vazio')


def sem_acento(s):
    return unicodedata.normalize('NFKD', s or '').encode('ascii', 'ignore').decode('ascii').upper()


def codigo_tela(cod):
    """Codigo como aparece na tela e na planilha: o espaco do comeco e o caractere que nao se ve viram palavra."""
    if not cod:
        return 'sem código'
    livre = cod.lstrip(' ')
    return '[espaço]' * (len(cod) - len(livre)) + ''.join(
        '[invisível]' if c != ' ' and unicodedata.category(c)[0] in 'CZ' else c for c in livre)


def cod_loja(cod, loja):
    return '%s/%s' % (codigo_tela(cod), codigo_tela(loja) if loja else '')


def problema_codigo(cod, loja=None, repetido=False):
    """[('codigo', motivo)] quando o codigo digitado nao acha este registro, ou acha outro; [] quando esta certo.
    Para o Protheus, ' 012635' e '012635' sao dois produtos; na tela e na nota os dois parecem o mesmo."""
    for nome, v in (('código', cod), ('loja', loja)):
        if v is None:
            continue
        if not v:
            return [('codigo', 'sem %s' % nome)]
        if v[0] == ' ':
            return [('codigo', '%s com espaço no começo' % nome)]
        if codigo_tela(v) != v:
            return [('codigo', '%s com caractere invisível' % nome)]
    return [('codigo', 'código repetido em outro registro')] if repetido else []


def repetidos(chaves):
    vistas, rep = set(), set()
    for k in chaves:
        (rep if k in vistas else vistas).add(k)
    return rep


def cpf_ok(d):
    if not re.fullmatch(r'\d{11}', d) or len(set(d)) == 1:
        return False
    for n in (9, 10):
        s = sum(int(d[i]) * (n + 1 - i) for i in range(n))
        if (s * 10) % 11 % 10 != int(d[n]):
            return False
    return True


def cnpj_ok(d):
    """Aceita o CNPJ alfanumerico (julho de 2026): cada caractere vale ord(c) - 48."""
    if not re.fullmatch(r'[0-9A-Z]{12}\d{2}', d) or len(set(d)) == 1:
        return False
    pesos = [6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2]
    for n in (12, 13):
        p = pesos[13 - n:]
        s = sum((ord(d[i]) - 48) * p[i] for i in range(n))
        r = s % 11
        if (0 if r < 2 else 11 - r) != int(d[n]):
            return False
    return True


def falta_documento(doc, tipo):
    """Problema do CNPJ/CPF ('' quando esta certo). tipo: F fisica, J juridica, outro = pelo tamanho."""
    d = re.sub(r'[^0-9A-Za-z]', '', doc or '').upper()
    if not d:
        return 'CNPJ/CPF vazio'
    ok = cpf_ok(d) if len(d) == 11 else (cnpj_ok(d) if len(d) == 14 else False)
    if not ok:
        return 'CNPJ/CPF inválido'
    if (tipo == 'F' and len(d) == 14) or (tipo == 'J' and len(d) == 11):
        return 'pessoa física/jurídica diferente do documento'
    return ''


def parece_orgao_publico(nome):
    n = sem_acento(nome).strip()
    if EMPRESA.search(n):
        return False
    return bool(GOV_INICIO.match(n) or GOV_MEIO.search(n))


def pct(a, b):
    return round(100.0 * a / b, 1) if b else None


def juntar(f):
    return ', '.join(x[1] for x in f)


def fmt_rs(v):
    """R$ 1.234,56 para texto de verificacao."""
    return 'R$ ' + ('{:,.2f}'.format(v).replace(',', '_').replace('.', ',').replace('_', '.'))


def fmt_doc(doc):
    d = re.sub(r'[^0-9A-Za-z]', '', doc or '').upper()
    if len(d) == 14:
        return '%s.%s.%s/%s-%s' % (d[:2], d[2:5], d[5:8], d[8:12], d[12:])
    if len(d) == 11:
        return '%s.%s.%s-%s' % (d[:3], d[3:6], d[6:9], d[9:])
    return d or None


def ie_vazia(ie):
    return ie in ('', 'ISENTO')


def gtin_ok(g):
    """GTIN-8, 12, 13 ou 14 com o digito verificador da GS1 (modulo 10, pesos 3 e 1). Vazio e SEM GTIN valem."""
    g = (g or '').strip().upper()
    if not g or g == 'SEM GTIN':
        return True
    if not re.fullmatch(r'\d{8}|\d{12,14}', g):
        return False
    soma = sum(int(d) * (3 if i % 2 == 0 else 1) for i, d in enumerate(reversed(g[:-1])))
    return (10 - soma % 10) % 10 == int(g[-1])


def campo_cad(k, nome, serve, base, chave, falta, usados, medida='preenchido'):
    """Cartao da visao Cadastros: quanto do campo k falta na base.
    medida: o que o percentual mede ('preenchido', 'válido', 'em ordem'); muda só o rótulo na tela."""
    falt = [r for r in base if any(x[0] == k for x in falta[chave(r)])]
    tot = len(base)
    return {'k': k, 'nome': nome, 'serve': serve, 'base': tot, 'falta': len(falt), 'medida': medida,
            'falta_uso': sum(1 for r in falt if chave(r) in usados), 'pct': pct(tot - len(falt), tot)}


def registro(cels, faltas, usado, valor=0.0, fil='', ch=None, v=None):
    r = {'c': cels, 'k': sorted({x[0] for x in faltas}), 'u': 1 if usado else 0, 'n': round(valor or 0, 2), 'f': fil}
    if ch is not None:  # chave no Protheus e valor bruto dos campos da planilha de correcao (correcao.CADASTROS)
        r['ch'], r['v'] = ch, v
        fora = next((x[1] for x in faltas if x[0] == 'codigo'), None)
        if fora:  # nao entra na planilha de correcao: a chave nao identifica o registro com seguranca
            r['fora'] = fora
    return r


# --------------------------------------------------------------------------------------------
# Verificacoes
# --------------------------------------------------------------------------------------------
def V(id_, aba, sev, titulo, unidade, colunas, fmt, linhas, o_que, importa, resolver, rotina, **kw):
    v = {'id': id_, 'aba': aba, 'sev': sev, 'titulo': titulo, 'unidade': unidade, 'colunas': colunas,
         'fmt': fmt, 'linhas': linhas, 'o_que': o_que, 'importa': importa, 'resolver': resolver, 'rotina': rotina,
         'sufixo': kw.get('sufixo', ''), 'extras': kw.get('extras', []), 'valor': kw.get('valor', False),
         'valor_prefixo': kw.get('valor_prefixo', ''), 'fixo': kw.get('fixo', False),
         'ok_texto': kw.get('ok_texto', ''), 'link': kw.get('link'), 'resumo_fixo': kw.get('resumo_fixo', ''),
         'cadastro': kw.get('cadastro', False)}
    return v


def L(fil, cels, q=1, n=0.0, x=0):
    return {'f': fil, 'c': cels, 'q': q, 'n': round(n, 2), 'x': x}


def ler_conhecimento():
    try:
        with open(ARQ_CONHECIMENTO, encoding='utf-8') as fh:
            k = json.load(fh)
    except (OSError, ValueError) as e:
        raise ErroCarga('Base de conhecimento ilegível (%s): %s' % (ARQ_CONHECIMENTO, e))
    for chave in ('aliquotas', 'cfop_sem_fornecimento', 'exterior', 'ncm_x_descricao', 'ncm_zerado', 'tipo_x_cfop'):
        if chave not in k:
            raise ErroCarga('Base de conhecimento sem a chave "%s" (%s).' % (chave, ARQ_CONHECIMENTO))
    return k


def calcular(t, desde, agora):
    ano = int(desde[:4])
    conh = ler_conhecimento()
    corte = '%d0101' % (ano + 1)
    vs = []

    # ---------------- indices ----------------
    prod = {r['B1_COD']: r for r in t['SB1']}
    rep_prod = repetidos(r['B1_COD'] for r in t['SB1'])
    rep_cli = repetidos((r['A1_FILIAL'], r['A1_COD'], r['A1_LOJA']) for r in t['SA1'])
    rep_forn = repetidos((r['A2_FILIAL'], r['A2_COD'], r['A2_LOJA']) for r in t['SA2'])
    ativos = [r for r in t['SB1'] if r['B1_MSBLQL'] != '1']
    com_nbs = {r['B5_COD'] for r in t['SB5'] if r['B5_NBS']}
    vend = defaultdict(float)
    for r in t['SD2']:
        vend[r['D2_COD']] += r['D2_TOTAL']
    comprados = {r['D1_COD'] for r in t['SD1']}
    cli = {(r['A1_FILIAL'], r['A1_COD'], r['A1_LOJA']): r for r in t['SA1']}
    compra_cli = defaultdict(float)
    comprou_cli = set()
    for r in t['SF2']:
        compra_cli[(r['F2_FILIAL'], r['F2_CLIENTE'], r['F2_LOJA'])] += r['F2_VALBRUT']
        comprou_cli.add((r['F2_FILIAL'], r['F2_CLIENTE'], r['F2_LOJA']))
    forn = [r for r in t['SA2'] if r['A2_MSBLQL'] != '1']
    compra_forn = defaultdict(float)
    vendeu_forn = set()
    for r in t['SF1']:
        compra_forn[(r['F1_FILIAL'], r['F1_FORNECE'], r['F1_LOJA'])] += r['F1_VALBRUT']
        vendeu_forn.add((r['F1_FILIAL'], r['F1_FORNECE'], r['F1_LOJA']))
    tes = {(r['F4_FILIAL'], r['F4_CODIGO']): r for r in t['SF4']}
    forn_idx = {(r['A2_FILIAL'], r['A2_COD'], r['A2_LOJA']): r for r in t['SA2']}
    forn_ex = {k for k, r in forn_idx.items() if r['A2_EST'] == 'EX'}

    # Origem predominante (>= 80% dos itens) nas compras do ano de fornecedor do Brasil, ja traduzida para o que a
    # Gnatus declara ao revender (conhecimento/regras.json, origem_mercadoria.revenda: 1 -> 2, 6 -> 7).
    # Fora: CFOP x9xx (retorno, remessa, outras entradas), que nao e compra da mercadoria.
    origem_revenda = conh.get('origem_mercadoria', {}).get('revenda') or {'1': '2', '6': '7'}
    ori_cont = defaultdict(lambda: defaultdict(int))
    for r in t['SD1']:
        o = (r['D1_CLASFIS'] or '')[:1]
        if o and o in '012345678' and r['D1_CF'][1:2] != '9' \
                and (r['D1_FILIAL'], r['D1_FORNECE'], r['D1_LOJA']) not in forn_ex:
            ori_cont[r['D1_COD']][origem_revenda.get(o, o)] += 1
    orig_nf = {}  # produto -> (origem esperada, itens com ela, itens comprados)
    for cod, cs in ori_cont.items():
        tot = sum(cs.values())
        o, n = max(cs.items(), key=lambda x: x[1])
        if n >= 0.8 * tot:
            orig_nf[cod] = (o, n, tot)

    # Credito de PIS/COFINS com o ICMS na base (compra de fornecedor do Brasil). Base esperada = total + frete +
    # seguro + despesas + IPI - ICMS destacado (Lei 14.592/2023, art. 6 e 7: o ICMS da compra nao da credito desde
    # 01/05/2023; conhecimento/regras.json, pis_cofins). Importacao fica de fora: a base dela e outra.
    cred_icms_forn = {}
    for r in t['SD1']:
        if r['D1_VALIMP5'] <= 0 or r['D1_VALICM'] <= 0:
            continue
        k = (r['D1_FILIAL'], r['D1_FORNECE'], r['D1_LOJA'])
        if k in forn_ex:
            continue
        esperada = (r['D1_TOTAL'] + r['D1_VALFRE'] + r['D1_SEGURO'] + r['D1_DESPESA'] + r['D1_VALIPI']
                    - r['D1_VALICM'])
        if r['D1_BASIMP5'] > esperada + 0.05:
            g = cred_icms_forn.setdefault(k, {'itens': 0, 'icms': 0.0, 'mais': 0.0, 'cred': 0.0, 'nfs': set()})
            g['itens'] += 1
            g['icms'] += r['D1_VALICM']
            g['mais'] += r['D1_VALICM'] * (r['D1_ALQIMP5'] + r['D1_ALQIMP6']) / 100
            g['cred'] += r['D1_VALIMP5'] + r['D1_VALIMP6']
            g['nfs'].add(r['D1_DOC'] + r['D1_SERIE'])

    regras = [r for r in t['F2B']]
    r_ibscbs = [r for r in regras if r['F2B_TRIB'] in TRIB_NOME]
    esc = {r['CJ2_CODIGO']: r for r in t['CJ2']}
    aliq = {}
    for r in t['F28']:
        aliq.setdefault(r['F28_CODIGO'], r['F28_ALIQ'])
    perf_todos_prod = {r['F24_CODIGO'] for r in t['F24']}
    todos_part = defaultdict(set)  # tppart -> perfis com TODOS
    for r in t['F22']:
        todos_part[r['F22_TPPART']].add(r['F22_CODIGO'])
    filiais_regra = sorted({r['F2B_FILIAL'] for r in r_ibscbs})

    def cct(r):
        e = esc.get(r['F2B_CODESC'])
        return (e['CJ2_CSTCCT'], e['CJ2_CST']) if e else ('', '')

    def vigente_em(r, data):
        return r['F2B_STATUS'] == '2' and r['F2B_VIGINI'] <= data and (not r['F2B_VIGFIM'] or r['F2B_VIGFIM'] >= data)

    hoje = agora.strftime('%Y%m%d')
    tem_200030 = any(r['CKB_CSTCCT'] == '200030' for r in t['CKB'])

    # ================= PRODUTOS =================
    # p1: equipamento de saude vendido no ano, coberto pelo perfil de produto TODOS com classificacao integral
    cct_todos = {cct(r)[0] for r in r_ibscbs if r['F2B_PERFPR'] in perf_todos_prod and vigente_em(r, hoje)}
    reduzidos = t.get('F24_EXPL_REDUZ', set())
    linhas = []
    if '000001' in cct_todos:
        for r in ativos:
            cod = r['B1_COD']
            if cod in vend and r['B1_POSIPI'].startswith(NCM_SAUDE) and cod not in reduzidos:
                linhas.append(L('', [codigo_tela(cod), r['B1_DESC'], ncm_fmt(r['B1_POSIPI']), 'Integral (000001)', vend[cod]],
                                n=vend[cod]))
    linhas.sort(key=lambda x: -x['n'])
    vs.append(V('p1', 'prod', 'crit', 'Equipamento de saúde na tributação integral', ['produto', 'produtos'],
                ['Produto', 'Descrição', 'NCM', 'Classificação hoje', 'Vendas no ano'], ['t', 't', 't', 't', 'rs'],
                linhas,
                'Todo produto cai no perfil de produto TODOS e sai com a Classificação Tributária 000001 (tributação '
                'integral). Aqui estão os vendidos em %d com NCM de equipamento médico e odontológico: 9018, 9019, '
                '9021, 9022, 8419 e 9402.' % ano,
                ('A tabela de Classificação Tributária do Protheus já traz a 200030, venda de dispositivos médicos do '
                 'Anexo IV, com redução de 60% no IBS e na CBS. ' if tem_200030 else
                 'A Classificação Tributária 200030 (dispositivos médicos do Anexo IV, redução de 60%) ainda não '
                 'está carregada no Protheus. ') +
                'A partir de %d, com a CBS inteira, item enquadrado que sai como 000001 paga a mais e o cliente perde '
                'a redução.' % (ano + 1),
                'O Fiscal confirma o enquadramento por NCM no Anexo IV. Depois, criar um perfil de produto com esses '
                'itens e uma escrituração com a classificação 200030, e testar uma nota na base TESTE.',
                'Configurador de Tributos > Perfis > Produto', sufixo=' vendidos em %d' % ano, valor=True,
                valor_prefixo='vendas', cadastro=True,
                ok_texto='nenhum produto de saúde vendido no ano sai pela classificação integral.'))

    # p6: ficha do produto (tudo o que falta, numa linha por produto); alimenta tambem a visao Cadastros
    syd = {r['YD_TEC'] for r in t['SYD']}
    el0 = {r['EL0_COD'] for r in t['EL0']}
    nbs_prod = {r['B5_COD']: r['B5_NBS'] for r in t['SB5'] if r['B5_NBS']}

    def e_servico(r):
        return r['B1_TIPO'] == 'SV' or bool(r['B1_CODISS'])

    zerado = conh['ncm_zerado']
    cod_zerado = re.compile(zerado['codigos_permitidos'])

    def ncm_zero_ok(r):
        """NCM 00000000 so vale para item sem mercadoria (conhecimento/regras.json, ncm_zerado)."""
        return r['B1_TIPO'].upper() in zerado['tipos_permitidos'] or bool(cod_zerado.fullmatch(r['B1_COD']))

    # NCM x descricao (conhecimento/regras.json, ncm_x_descricao). E indicio, nao prova.
    nd = conh['ncm_x_descricao']
    peso_volume = re.compile(r'\d\s*(?:G|GR|GRS|ML|KG)\b')
    posicoes = [(p['ncm'], p['mercadoria'], re.compile(r'\b(?:%s)' % '|'.join(re.escape(x) for x in p['palavras'])),
                 p.get('aceita_peso_ou_volume')) for p in nd['posicoes']]
    inicios = [(re.compile(r'(?:%s)\b' % '|'.join(re.escape(x) for x in i['palavras'])), i['mercadoria'], i['capitulos'])
               for i in nd['inicio_da_descricao']]

    def ncm_estranho(r):
        """Por que o NCM chama a atencao, ou None."""
        if r['B1_COD'] in nd['conferidos']:
            return None
        ncm, desc = r['B1_POSIPI'], sem_acento(r['B1_DESC'])
        for inicio, mercadoria, palavras, peso in posicoes:
            if ncm.startswith(inicio) and not palavras.search(desc) and not (peso and peso_volume.search(desc)):
                return 'NCM é de %s' % mercadoria
        for palavras, mercadoria, capitulos in inicios:
            if palavras.match(desc) and ncm[:2] not in capitulos:
                return 'NCM não é de %s' % mercadoria
        return None

    def faltas_prod(r):
        f = problema_codigo(r['B1_COD'], repetido=r['B1_COD'] in rep_prod)
        ncm = r['B1_POSIPI']
        if not ncm:
            f.append(('ncm', 'NCM vazio'))
        elif not re.fullmatch(r'\d{8}', ncm):
            f.append(('ncm', 'NCM fora do formato (%s)' % ncm))
        elif ncm == '00000000':
            if not ncm_zero_ok(r):
                f.append(('ncm', 'NCM 00000000, que só vale para serviço'))
        elif ncm not in syd:
            f.append(('ncm', 'NCM fora da tabela de NCM'))
        elif r['B1_COD'] in estranho:
            f.append(('ncm', estranho[r['B1_COD']]))
        if not r['B1_ORIGEM']:
            f.append(('origem', 'origem vazia'))
        if e_servico(r):
            nbs = nbs_prod.get(r['B1_COD'])
            if not nbs:
                f.append(('nbs', 'serviço sem NBS'))
            elif nbs not in el0:
                f.append(('nbs', 'NBS fora da tabela NBS'))
        if not r['B1_GRTRIB']:
            f.append(('grupo', 'grupo tributário vazio'))
        if r['B1_TIPO'] == 'SV':
            if not r['B1_CODISS']:
                f.append(('codiss', 'serviço sem código de serviço (lista da LC 116)'))
            if not r['B1_TRIBMUN']:
                f.append(('tribmun', 'serviço sem código de tributação municipal'))
        if not gtin_ok(r['B1_CODGTIN']):
            f.append(('gtin', 'GTIN inválido (%s)' % r['B1_CODGTIN'].strip()))
        o = orig_nf.get(r['B1_COD'])
        if o and r['B1_ORIGEM'] and r['B1_ORIGEM'] != o[0]:
            f.append(('origem', 'origem %s no cadastro e %s na nota do fornecedor' % (r['B1_ORIGEM'], o[0])))
        return f

    estranho = {}
    for r in ativos:
        if r['B1_POSIPI'] in syd and r['B1_POSIPI'] != '00000000':
            e = ncm_estranho(r)
            if e:
                estranho[r['B1_COD']] = e
    falta_p = {r['B1_COD']: faltas_prod(r) for r in ativos}
    linhas = []
    for r in ativos:
        f = falta_p[r['B1_COD']]
        if f:
            v = vend.get(r['B1_COD'])
            linhas.append(L('', [codigo_tela(r['B1_COD']), r['B1_DESC'], TIPO_PROD.get(r['B1_TIPO'], r['B1_TIPO']), juntar(f),
                                 v if v else None], x=1 if r['B1_COD'] in vend else 0))
    linhas.sort(key=lambda x: (-x['x'], -(x['c'][4] or 0), x['c'][0]))
    vs.append(V('p6', 'prod', 'warn', 'Produto com cadastro incompleto', ['produto', 'produtos'],
                ['Produto', 'Descrição', 'Tipo', 'O que falta', 'Vendas no ano'], ['t', 't', 't', 't', 'rs'], linhas,
                'Produtos ativos com algum campo fiscal vazio ou inválido: NCM (vazio, fora do formato de 8 dígitos, '
                '00000000 em item que não é serviço, fora da tabela de NCM do Protheus ou de outra '
                'mercadoria), origem (vazia ou diferente da origem na nota do fornecedor nas compras do ano), NBS, '
                'código de serviço e código de tributação municipal do serviço, grupo tributário e GTIN com dígito '
                'errado. Também aponta o código vazio, com espaço no começo ou com caractere invisível, que faz o '
                'Protheus tratar como dois produtos o que na tela parece um só. Cada linha junta tudo o que falta no '
                'produto.',
                'NCM, origem e NBS decidem a classificação do IBS e da CBS e vão em toda nota. O grupo tributário '
                'liga o produto às exceções fiscais de ICMS e IPI.',
                'Começar pelos vendidos no ano. Corrigir no cadastro do produto; o NBS fica no Complemento do '
                'Produto. NCM fora da tabela: conferir na tabela da Receita e, se estiver certo, incluir na tabela de '
                'NCM do Protheus.', 'Cadastro de Produtos', sufixo=' de %s ativos' % mil(len(ativos)),
                extras=[{'tipo': 'x', 'rotulo': 'vendidos em %d' % ano}], cadastro=True,
                link=['cad', 'prod', 'Abrir em Cadastros'],
                ok_texto='todo produto ativo tem NCM, origem coerente com as compras, grupo tributário, GTIN válido '
                         'e, se for serviço, NBS e códigos de serviço.'))

    # p7: origem do cadastro x origem na nota do fornecedor (so produtos comprados no ano)
    div = {cod for cod, f in falta_p.items() if any(x[0] == 'origem' and 'nota do fornecedor' in x[1] for x in f)}
    nacional = ('0', '3', '4', '5', '8')
    icms_mais = defaultdict(float)
    for r in t['SD2']:
        cod = r['D2_COD']
        if cod in div and r['D2_PICM'] in (7, 12) and r['D2_VALICM'] > 0 and prod[cod]['B1_ORIGEM'] in nacional \
                and orig_nf[cod][0] in ('2', '7'):
            icms_mais[cod] += r['D2_BASEICM'] * (r['D2_PICM'] - 4) / 100
    linhas = []
    for cod in div:
        r = prod[cod]
        o, n, tot = orig_nf[cod]
        linhas.append(L('', [codigo_tela(cod), r['B1_DESC'], TIPO_PROD.get(r['B1_TIPO'], r['B1_TIPO']),
                             ORIGEM.get(r['B1_ORIGEM'], r['B1_ORIGEM']),
                             '%s (%d de %d itens)' % (ORIGEM.get(o, o), n, tot), vend.get(cod) or None,
                             icms_mais.get(cod) or None], n=vend.get(cod, 0), x=1 if cod in vend else 0))
    linhas.sort(key=lambda x: (-x['n'], x['c'][0]))
    n_orig4 = sum(1 for r in ativos if r['B1_ORIGEM'] == '4')
    vs.append(V('p7', 'prod', 'warn', 'Origem do produto diferente da nota do fornecedor', ['produto', 'produtos'],
                ['Produto', 'Descrição', 'Tipo', 'Origem no cadastro', 'Origem na nota do fornecedor',
                 'Vendas no ano', 'ICMS a mais no ano'], ['t', 't', 't', 't', 't', 'rs', 'rs'], linhas,
                'Produtos ativos comprados no ano de fornecedor do Brasil em que a origem do cadastro não bate com a '
                'origem da nota do fornecedor (quando pelo menos 80% dos itens comprados trazem a mesma origem). '
                'Importação direta do fornecedor (1 e 6) conta como estrangeira adquirida no mercado interno (2 e 7), '
                'que é o que a Gnatus declara ao revender. Retornos e outras entradas (CFOP x9xx) ficam de fora.',
                'A origem vai na CST de toda nota. Importado vendido como nacional sai com ICMS interestadual de 7%% '
                'ou 12%% em vez de 4%% (a última coluna estima a diferença em %d) e informa ao cliente uma origem '
                'que não é a dele. A origem 4 (processo produtivo básico) só vale para quem tem habilitação em PPB: '
                'hoje %s produtos ativos a usam, quase todos de revenda com NCM 9018.49.99, e só os comprados no '
                'ano puderam ser comparados.' % (ano, mil(n_orig4)),
                'Conferir a origem na nota do fornecedor e corrigir o Cadastro de Produtos, ou pedir ao '
                'fornecedor que corrija a nota dele. O Fiscal decide a origem 4: se a Gnatus ou o fabricante não tem '
                'PPB, trocar por 0, 3, 5 ou 8 conforme o conteúdo importado.',
                'Cadastro de Produtos', sufixo=' comprados em %d' % ano, valor=True, valor_prefixo='vendas',
                extras=[{'tipo': 'x', 'rotulo': 'vendidos em %d' % ano}], cadastro=True,
                link=['cad', 'prod', 'Abrir em Cadastros', 'campo:origem'],
                ok_texto='a origem de todo produto comprado no ano bate com a nota do fornecedor.'))

    # p8: NCM de outra mercadoria (indicio pela descricao)
    linhas = []
    for r in ativos:
        cod = r['B1_COD']
        if cod in estranho:
            nota = ' e '.join(x for x, tem in (('vendido', cod in vend), ('comprado', cod in comprados)) if tem)
            linhas.append(L('', [codigo_tela(cod), r['B1_DESC'], TIPO_PROD.get(r['B1_TIPO'], r['B1_TIPO']),
                                 ncm_fmt(r['B1_POSIPI']), estranho[cod], nota or 'não'],
                            x=1 if nota else 0))
    linhas.sort(key=lambda x: (not x['c'][5].startswith('vendido'), -x['x'], x['c'][3], x['c'][0]))
    vs.append(V('p8', 'prod', 'warn', 'NCM que não combina com a descrição', ['produto', 'produtos'],
                ['Produto', 'Descrição', 'Tipo', 'NCM no cadastro', 'Por que não combina', 'Nota no ano'], ['t'] * 6,
                linhas,
                'Produtos ativos em que o NCM existe, mas é de outra mercadoria: por exemplo, resistor e placa com NCM '
                'de óleo lubrificante ou de cimento dentário. A verificação compara a descrição com %d grupos de NCM '
                'em que já apareceu erro na Gnatus. É um indício: quem não está na lista não está provado certo.'
                % (len(posicoes) + len(inicios)),
                'O NCM decide a classificação do IBS e da CBS, o IPI, o imposto de importação e as reduções, e vai na '
                'nota e no SPED. Como o código existe na tabela, a SEFAZ autoriza a nota e o erro só aparece numa '
                'fiscalização.',
                'Começar pelos que tiveram nota no ano. Corrigir no Cadastro de Produtos. '
                'Se o NCM estiver certo apesar do aviso, avisar a TI, que põe o produto na lista de conferidos.',
                'Cadastro de Produtos', sufixo=' de %s ativos' % mil(len(ativos)),
                extras=[{'tipo': 'x', 'rotulo': 'com nota em %d' % ano}], cadastro=True,
                link=['cad', 'prod', 'Abrir em Cadastros', 'campo:ncm'],
                ok_texto='nenhum produto ativo tem NCM de outra mercadoria nos grupos comparados.'))

    # p9: tipo do cadastro x CFOP das notas do ano (conhecimento/regras.json, tipo_x_cfop)
    tc = conh['tipo_x_cfop']
    contra = {}  # (movimento, final do CFOP, tipo do produto) -> numero da contradicao
    for i, c in enumerate(tc['contradicoes']):
        for final in tc['cfop_finais'][c['cfop']]:
            for tipo in c['tipos']:
                contra[(c['movimento'], final, tipo)] = i
    importados = {r['D1_COD'] for r in t['SD1'] if r['D1_CF'].startswith('3')}
    grupos, ipi_producao, ipi_importado = {}, 0.0, 0.0
    for mov, tab, px in (('venda', 'SD2', 'D2'), ('compra', 'SD1', 'D1')):
        for r in t[tab]:
            p = prod.get(r[px + '_COD'])
            i = contra.get((mov, r[px + '_CF'][1:], p['B1_TIPO'].upper())) if p else None
            if i is None or p['B1_COD'] in tc['conferidos']:
                continue
            g = grupos.setdefault((r[px + '_FILIAL'], r[px + '_COD']),
                                  {'venda': 0.0, 'compra': 0.0, 'ipi': 0.0, 'tes': defaultdict(set)})
            g[mov] += r[px + '_TOTAL']
            g['tes'][i].add(r[px + '_TES'])
            if mov == 'venda':
                g['ipi'] += r['D2_VALIPI']
                if tc['contradicoes'][i]['cfop'] == 'venda_producao':
                    ipi_producao += r['D2_VALIPI']
                    if p['B1_ORIGEM'] in ('1', '6') or p['B1_COD'] in importados:
                        ipi_importado += r['D2_VALIPI']
    linhas = []
    for (fil, cod), g in grupos.items():
        r = prod[cod]
        linhas.append(L(fil, [codigo_tela(cod), r['B1_DESC'], TIPO_PROD.get(r['B1_TIPO'].upper(), r['B1_TIPO']),
                              '; '.join('%s (TES %s)' % (tc['contradicoes'][i]['texto'], ', '.join(sorted(g['tes'][i])))
                                        for i in sorted(g['tes'])),
                              g['venda'] or None, g['ipi'] or None, g['compra'] or None,
                              ORIGEM.get(r['B1_ORIGEM'], r['B1_ORIGEM'] or 'vazia')], n=g['venda'],
                        x=1 if g['ipi'] else 0))
    linhas.sort(key=lambda x: (-x['n'], -(x['c'][6] or 0), x['c'][0]))
    vs.append(V('p9', 'prod', 'warn', 'Tipo do produto em contradição com o CFOP', ['produto', 'produtos'],
                ['Produto', 'Descrição', 'Tipo no cadastro', 'O que as notas dizem', 'Vendas nesse CFOP',
                 'IPI dessas vendas', 'Compras nesse CFOP', 'Origem'], ['t', 't', 't', 't', 'rs', 'rs', 'rs', 't'], linhas,
                'Compara o tipo do cadastro com o CFOP das notas de %d. Aponta produto de revenda vendido como '
                'produção própria, produto acabado vendido ou comprado como revenda, item de revenda comprado para '
                'industrialização, matéria-prima comprada para revenda, para uso e consumo ou para o ativo '
                'imobilizado, e casos parecidos. Cada linha junta as contradições de um produto na filial, com as '
                'TES usadas.' % ano,
                'Em geral, um dos dois está errado: o tipo ou a TES. O tipo decide o bloco K e o inventário do SPED; a '
                'TES decide o CFOP e o IPI. As vendas com CFOP de produção própria apontadas aqui destacaram R$ %s de '
                'IPI em %d, sendo R$ %s em produto importado pela Gnatus. Até 31/12/2026, quem importa destaca o IPI '
                'também na revenda: trocar a TES não pode tirar esse imposto da nota.'
                % (mil(round(ipi_producao)), ano, mil(round(ipi_importado))),
                'O Fiscal decide produto a produto se a Gnatus fabrica ou só revende. Se fabrica, corrigir o tipo no '
                'Cadastro de Produtos. Se só revende, corrigir a TES da venda ou '
                'da compra; em produto importado pela Gnatus, a TES de revenda usada em 2026 tem de destacar IPI. Se '
                'os dois estão certos (item usado na produção e também vendido), avisar a TI, que põe o produto na '
                'lista de conferidos.',
                'Cadastro de Produtos e Cadastro de TES', sufixo=' com nota em %d' % ano, valor=True,
                valor_prefixo='vendas', extras=[{'tipo': 'x', 'rotulo': 'com IPI destacado na venda'}],
                ok_texto='o tipo de todo produto com nota no ano bate com o CFOP.'))

    # p2: servico sem NBS
    serv = [r for r in ativos if r['B1_TIPO'] == 'SV' or r['B1_CODISS']]
    linhas = [L('', [codigo_tela(r['B1_COD']), r['B1_DESC'], TIPO_PROD.get(r['B1_TIPO'], r['B1_TIPO']), 'vazio',
                     r['B1_CODISS'] or '-'], x=1 if r['B1_COD'] in vend else 0)
              for r in serv if r['B1_COD'] not in com_nbs]
    linhas.sort(key=lambda x: (-x['x'], x['c'][0]))
    vs.append(V('p2', 'prod', 'warn', 'Serviço sem código NBS', ['serviço', 'serviços'],
                ['Produto', 'Descrição', 'Tipo', 'NBS hoje', 'Código ISS'], ['t'] * 5, linhas,
                'Produtos de serviço, do tipo serviço ou com código de serviço do ISS, sem o NBS no Complemento do '
                'Produto.',
                'A NFS-e nacional e a classificação do IBS e da CBS no serviço partem do NBS. Sem ele, a correlação '
                'Código de Tributação Nacional, NBS e Classificação Tributária não tem por onde começar.',
                'Preencher o NBS no Complemento do Produto. A correlação carregada no Protheus mostra os codigos '
                'válidos para cada serviço.', 'Complemento do Produto', sufixo=' de %s ativos' % mil(len(serv)),
                extras=[{'tipo': 'x', 'rotulo': 'vendidos em %d' % ano}], cadastro=True,
                ok_texto='todo serviço ativo tem o NBS preenchido.'))

    # p3: mercadoria com NCM 00000000 vendida
    linhas = [L('', [codigo_tela(r['B1_COD']), r['B1_DESC'], TIPO_PROD.get(r['B1_TIPO'], r['B1_TIPO']), '0000.00.00',
                     vend[r['B1_COD']]], n=0)
              for r in ativos if r['B1_POSIPI'] == '00000000' and r['B1_COD'] in vend and not ncm_zero_ok(r)]
    vs.append(V('p3', 'prod', 'warn', 'Mercadoria com NCM 00000000', ['item', 'itens'],
                ['Produto', 'Descrição', 'Tipo', 'NCM hoje', 'Vendas no ano'], ['t', 't', 't', 't', 'rs'], linhas,
                'Matéria-prima e revenda vendidas em %d com NCM 00000000, que só serve para serviço.' % ano,
                'A Classificação Tributária e as reduções do IBS e da CBS são por NCM. Com NCM zerado, o item nunca '
                'entra numa regra especifica e a nota pode ser rejeitada.',
                'Informar o NCM correto no cadastro do produto.', 'Cadastro de Produtos',
                sufixo=' vendidos em %d' % ano, cadastro=True,
                ok_texto='nenhuma mercadoria vendida no ano tem NCM 00000000.'))

    # p4: produto ativo sem NCM
    linhas = [L('', [codigo_tela(r['B1_COD']), r['B1_DESC'], TIPO_PROD.get(r['B1_TIPO'], r['B1_TIPO']), 'vazio',
                     'sim' if r['B1_COD'] in vend else 'não'], x=1 if r['B1_COD'] in vend else 0)
              for r in ativos if not r['B1_POSIPI']]
    linhas.sort(key=lambda x: (-x['x'], x['c'][0]))
    vs.append(V('p4', 'prod', 'info', 'Produto ativo sem NCM', ['produto', 'produtos'],
                ['Produto', 'Descrição', 'Tipo', 'NCM hoje', 'Vendido no ano'], ['t'] * 5, linhas,
                'Produtos desbloqueados sem NCM no cadastro.', 'Não mudam nenhum valor hoje, mas travam a primeira '
                'venda.', 'Preencher o NCM ou bloquear o produto.', 'Cadastro de Produtos',
                extras=[{'tipo': 'x', 'rotulo': 'vendidos em %d' % ano}], cadastro=True,
                ok_texto='todo produto ativo tem NCM.'))

    # p5: origem
    linhas = [L('', [codigo_tela(r['B1_COD']), r['B1_DESC'], TIPO_PROD.get(r['B1_TIPO'], r['B1_TIPO']), 'vazia',
                     'sim' if r['B1_COD'] in vend else 'não']) for r in ativos if not r['B1_ORIGEM']]
    vs.append(V('p5', 'prod', 'warn', 'Origem do produto preenchida', ['produto sem origem', 'produtos sem origem'],
                ['Produto', 'Descrição', 'Tipo', 'Origem hoje', 'Vendido no ano'], ['t'] * 5, linhas,
                'Se todo produto ativo tem a origem (nacional, importado e as demais).',
                'A origem entra no perfil de produto e na CST.', 'Preencher a origem no cadastro do produto.',
                'Cadastro de Produtos', cadastro=True,
                ok_texto='os %s produtos ativos têm a origem preenchida.' % mil(len(ativos))))

    # visao Cadastros: produtos
    serv_ativos = [r for r in ativos if e_servico(r)]
    sv_ativos = [r for r in ativos if r['B1_TIPO'] == 'SV']
    grupos_sf7 = sorted({r['F7_GRTRIB'] for r in t['SF7'] if r['F7_GRTRIB']})
    ch_p = lambda r: r['B1_COD']  # noqa: E731
    cad = {'prod': {
        'titulo': 'Produtos', 'unidade': ['produto', 'produtos'], 'rotina': 'Cadastro de Produtos',
        'escopo': 'Produtos ativos, com os campos que pesam no IBS e na CBS.',
        'rotulos': {'incompletos': 'Com cadastro incompleto', 'uso': 'Só os vendidos em %d' % ano,
                    'uso_curto': 'vendidos em %d' % ano, 'uso_um': 'vendido em %d' % ano},
        'colunas': ['Produto', 'Descrição', 'Tipo', 'NCM', 'Origem', 'NBS', 'Grupo tributário', 'Serviço (ISS)',
                    'GTIN', 'O que falta', 'Vendas no ano'],
        'fmt': ['t', 't', 't', 't', 't', 't', 't', 't', 't', 't', 'rs'],
        'campos': [
            campo_cad('ncm', 'NCM', 'Classificação Tributária e reduções do IBS e da CBS; vai em toda nota de '
                      'mercadoria. Conta o vazio, o zerado, o que não existe na tabela e o que é de outra '
                      'mercadoria.', ativos, ch_p, falta_p, vend, medida='em ordem'),
            campo_cad('origem', 'Origem', 'Entra no perfil de produto e na CST. Nos produtos comprados no ano, '
                      'conferida com a origem da nota do fornecedor.', ativos, ch_p, falta_p, vend, medida='em ordem'),
            campo_cad('nbs', 'NBS dos serviços', 'Classifica o serviço no IBS, na CBS e na NFS-e nacional. Conta só '
                      'os %s serviços ativos.' % mil(len(serv_ativos)), serv_ativos, ch_p, falta_p, vend),
            campo_cad('grupo', 'Grupo tributário', 'Liga o produto às exceções fiscais de ICMS e IPI (grupos %s). '
                      'Não muda o IBS e a CBS.' % (', '.join(grupos_sf7) or '-'), ativos, ch_p, falta_p, vend),
            campo_cad('codiss', 'Código de serviço (ISS)', 'Item da lista de serviços (LC 116) que vai na NFS-e e '
                      'na correlação com o NBS; o ISS segue até 2032. Conta só os %s produtos do tipo serviço.'
                      % mil(len(sv_ativos)), sv_ativos, ch_p, falta_p, vend),
            campo_cad('tribmun', 'Código de tributação municipal', 'Código do serviço na lista do município, pedido '
                      'pela NFS-e Nacional (confirmar com o Fiscal se Barretos exige). Conta só os produtos do tipo '
                      'serviço.', sv_ativos, ch_p, falta_p, vend),
            campo_cad('gtin', 'GTIN', 'Código de barras GS1 que vai na NF-e; dígito errado é rejeição da nota. Vazio '
                      'vale (a nota sai com SEM GTIN).', ativos, ch_p, falta_p, vend, medida='válido'),
        ],
        'registros': []}}
    for r in ativos:
        cod = r['B1_COD']
        f = falta_p[cod]
        nbs = nbs_prod.get(cod)
        cad['prod']['registros'].append(registro(
            [codigo_tela(cod), r['B1_DESC'], TIPO_PROD.get(r['B1_TIPO'], r['B1_TIPO']),
             ncm_fmt(r['B1_POSIPI']) if r['B1_POSIPI'] else 'vazio',
             ORIGEM.get(r['B1_ORIGEM'], r['B1_ORIGEM'] or 'vazia'),
             (nbs or 'vazio') if e_servico(r) else None, r['B1_GRTRIB'] or 'vazio',
             ('%s / %s' % (r['B1_CODISS'] or 'vazio', r['B1_TRIBMUN'] or 'vazio')) if r['B1_TIPO'] == 'SV' else None,
             r['B1_CODGTIN'].strip() or None, juntar(f) or 'completo',
             vend.get(cod) or None], f, cod in vend, vend.get(cod, 0),
            ch=['', cod, ''], v=[r['B1_POSIPI'], r['B1_ORIGEM'], r['B1_GRTRIB'], r['B1_CODISS'], r['B1_TRIBMUN'],
                                 r['B1_CODGTIN'].strip()]))

    # ================= FORNECEDORES =================
    nac_forn = [r for r in forn if r['A2_EST'] != 'EX']

    def linha_forn(r, campo_txt):
        k = (r['A2_FILIAL'], r['A2_COD'], r['A2_LOJA'])
        c = compra_forn.get(k)
        return L(k[0], [cod_loja(*k[1:]), r['A2_NOME'], r['A2_EST'], campo_txt, c if c else None],
                 x=1 if k in vendeu_forn else 0)

    def ordena_valor(ls):
        ls.sort(key=lambda x: (-(x['c'][4] or 0), x['c'][0]))
        return ls

    cc2 = {(r['CC2_EST'], r['CC2_CODMUN']): r['CC2_MUN'] for r in t['CC2']}

    def falta_municipio(uf, cod):
        if not cod:
            return [('mun', 'município vazio')]
        if (uf, cod) not in cc2:
            return [('mun', 'município fora da tabela de municípios')]
        return []

    def falta_doc(doc, tipo):
        x = falta_documento(doc, tipo)
        return [('doc', x)] if x else []

    def municipio(uf, cod):
        if not cod:
            return 'vazio'
        nome = cc2.get((uf, cod))
        return '%s/%s' % (nome, uf) if nome else '%s/%s (fora da tabela)' % (cod, uf)

    def faltas_forn(r):
        chave = (r['A2_FILIAL'], r['A2_COD'], r['A2_LOJA'])
        cod = problema_codigo(r['A2_COD'], r['A2_LOJA'], chave in rep_forn)
        if r['A2_EST'] == 'EX':
            f = cod
            if not r['A2_PAIS']:
                f.append(('pais', 'país vazio'))
            if not r['A2_CODPAIS']:
                f.append(('pais', 'país do Banco Central vazio'))
            return f
        f = cod + falta_doc(r['A2_CGC'], r['A2_TIPO']) + falta_municipio(r['A2_EST'], r['A2_COD_MUN'])
        if not r['A2_SIMPNAC']:
            f.append(('simples', 'Simples não informado'))
        if not r['A2_CONTRIB']:
            f.append(('contrib', 'contribuinte não informado'))
        if r['A2_TIPO'] == 'F' and not r['A2_INDRUR']:
            f.append(('rural', 'produtor rural não informado'))
        if r['A2_CONTRIB'] == '1' and ie_vazia(r['A2_INSCR']):
            f.append(('ie', 'contribuinte sem inscrição estadual'))
        if chave in cred_icms_forn:
            f.append(('dedpis', 'crédito de PIS/COFINS com o ICMS na base (dedução: %s)'
                      % DEDBSPC.get(r['A2_DEDBSPC'], r['A2_DEDBSPC'] or 'vazia')))
        return f

    ch_f = lambda r: (r['A2_FILIAL'], r['A2_COD'], r['A2_LOJA'])  # noqa: E731
    falta_f = {ch_f(r): faltas_forn(r) for r in forn}
    linhas = [linha_forn(r, juntar(falta_f[ch_f(r)])) for r in forn if falta_f[ch_f(r)]]
    linhas.sort(key=lambda x: (-x['x'], -(x['c'][4] or 0), x['c'][0]))
    vs.append(V('f6', 'forn', 'warn', 'Fornecedor com cadastro incompleto', ['fornecedor', 'fornecedores'],
                ['Fornecedor', 'Nome', 'UF', 'O que falta', 'Compras no ano'], ['t', 't', 't', 't', 'rs'], linhas,
                'Fornecedores ativos com algum campo fiscal vazio ou inválido. No Brasil: CNPJ ou CPF (vazio, com '
                'dígito errado ou trocado entre pessoa física e jurídica), município (vazio ou fora da tabela de '
                'municípios), optante do Simples, contribuinte do ICMS, inscrição estadual do contribuinte, na pessoa '
                'física o indicador de produtor rural e, em quem vendeu no ano, a dedução do ICMS na base do crédito '
                'de PIS/COFINS. No exterior: o país e o país do Banco Central. O CNPJ alfanumérico já é aceito.',
                'Esses campos decidem o crédito de IBS e CBS na compra, a TES de entrada e a escrituração. O Simples '
                'e o produtor rural mudam o crédito a partir de %d.' % (ano + 1),
                'Começar pelos que venderam no ano, do maior volume para o menor. Simples no portal do Simples '
                'Nacional, inscrição estadual no Sintegra.', 'Cadastro de Fornecedores',
                sufixo=' ativos', extras=[{'tipo': 'x', 'rotulo': 'venderam em %d' % ano}],
                link=['cad', 'forn', 'Abrir em Cadastros'],
                ok_texto='todo fornecedor ativo tem os campos fiscais preenchidos.'))
    linhas = ordena_valor([linha_forn(r, 'em branco') for r in nac_forn if not r['A2_SIMPNAC']])
    vs.append(V('f1', 'forn', 'warn', 'Optante do Simples não informado', ['fornecedor', 'fornecedores'],
                ['Fornecedor', 'Nome', 'UF', 'Simples hoje', 'Compras no ano'], ['t', 't', 't', 't', 'rs'], linhas,
                'O campo Optante Simples Nacional está em branco no cadastro do fornecedor brasileiro ativo.',
                'A partir de %d o crédito de IBS e CBS na compra de optante do Simples segue regra própria. Sem a '
                'marcação, o Protheus trata todos como regime normal e o crédito pode sair a maior ou a menor.'
                % (ano + 1),
                'Consultar o CNPJ no portal do Simples Nacional e marcar Sim ou Não no cadastro. Comecar pelos que '
                'venderam no ano, do maior volume para o menor.', 'Cadastro de Fornecedores',
                sufixo=' ativos', extras=[{'tipo': 'x', 'rotulo': 'venderam em %d' % ano}],
                ok_texto='todo fornecedor ativo tem o Simples Nacional informado.'))
    linhas = ordena_valor([linha_forn(r, 'em branco') for r in nac_forn if not r['A2_CONTRIB']])
    vs.append(V('f2', 'forn', 'warn', 'Contribuinte do ICMS não informado', ['fornecedor', 'fornecedores'],
                ['Fornecedor', 'Nome', 'UF', 'Contribuinte hoje', 'Compras no ano'], ['t', 't', 't', 't', 'rs'],
                linhas, 'O campo Contribuinte está em branco no fornecedor brasileiro ativo.',
                'A marcação decide a TES de entrada e o crédito de ICMS.',
                'Conferir a inscrição estadual no Sintegra e marcar Sim ou Não.', 'Cadastro de Fornecedores',
                sufixo=' ativos', extras=[{'tipo': 'x', 'rotulo': 'venderam em %d' % ano}],
                ok_texto='todo fornecedor ativo tem a marcação de contribuinte.'))
    linhas = ordena_valor([linha_forn(r, 'vazio') for r in nac_forn if not r['A2_COD_MUN']])
    vs.append(V('f3', 'forn', 'warn', 'Fornecedor sem município', ['fornecedor', 'fornecedores'],
                ['Fornecedor', 'Nome', 'UF', 'Município hoje', 'Compras no ano'], ['t', 't', 't', 't', 'rs'], linhas,
                'Fornecedor brasileiro ativo sem o código do município.',
                'O município entra na escrituração e na NFS-e de serviço tomado. Sem ele, a nota não fecha.',
                'Preencher o município no cadastro do fornecedor.', 'Cadastro de Fornecedores', sufixo=' ativos',
                extras=[{'tipo': 'x', 'rotulo': 'venderam em %d' % ano}],
                ok_texto='todo fornecedor brasileiro ativo tem município.'))
    linhas = ordena_valor([linha_forn(r, 'vazio') for r in nac_forn if not r['A2_CGC']])
    vs.append(V('f4', 'forn', 'info', 'Fornecedor sem CNPJ ou CPF', ['fornecedor', 'fornecedores'],
                ['Fornecedor', 'Nome', 'UF', 'Documento hoje', 'Compras no ano'], ['t', 't', 't', 't', 'rs'], linhas,
                'Fornecedor brasileiro ativo sem documento.',
                'Não muda valor hoje; impede a escrituração da primeira nota.',
                'Completar o documento ou bloquear o fornecedor.', 'Cadastro de Fornecedores',
                sufixo=' ativos, fora os do exterior', extras=[{'tipo': 'x', 'rotulo': 'venderam em %d' % ano}],
                ok_texto='todo fornecedor brasileiro ativo tem CNPJ ou CPF.'))

    def cobertura(tppart, quem):
        linhas_c = []
        perfis_ok = set()
        for fil in filiais_regra:
            for trib, nome in TRIB_NOME.items():
                regs = [r for r in r_ibscbs if r['F2B_FILIAL'] == fil and r['F2B_TRIB'] == trib and vigente_em(r, hoje)]
                pa = {r['F2B_PERFPA'] for r in regs}
                achou = pa & todos_part.get(tppart, set())
                if achou:
                    perfis_ok |= achou
                else:
                    linhas_c.append(L(fil, [fil, nome, ', '.join(sorted(pa)) or 'sem regra vigente',
                                            'sem perfil TODOS', 'só os %s listados no perfil' % quem]))
        return linhas_c, perfis_ok

    linhas, perfis = cobertura('1', 'fornecedores')
    vs.append(V('f5', 'forn', 'warn', 'Fornecedor coberto pelas regras de IBS e CBS', ['regra', 'regras'],
                ['Filial', 'Tributo', 'Perfis de participante', 'Situação', 'Alcance'], ['t'] * 5, linhas,
                'Se as regras vigentes de IBS e CBS alcançam todo fornecedor pelo perfil de participante TODOS.',
                'Fornecedor fora do perfil sai sem IBS e CBS na entrada.',
                'Incluir o fornecedor TODOS no perfil de participante da regra.',
                'Configurador de Tributos > Perfis > Participante', sufixo=' sem o fornecedor TODOS',
                ok_texto='todo fornecedor entra nas regras pelo perfil TODOS (%s).' % (', '.join(sorted(perfis)) or '-')))

    # visao Cadastros: fornecedores
    pf_forn = [r for r in nac_forn if r['A2_TIPO'] == 'F']
    contrib_forn = [r for r in nac_forn if r['A2_CONTRIB'] == '1']
    ex_forn = [r for r in forn if r['A2_EST'] == 'EX']
    cad['forn'] = {
        'titulo': 'Fornecedores', 'unidade': ['fornecedor', 'fornecedores'], 'rotina': 'Cadastro de Fornecedores',
        'escopo': 'Fornecedores ativos, com os campos que pesam no IBS e na CBS.',
        'rotulos': {'incompletos': 'Com cadastro incompleto', 'uso': 'Só os que venderam em %d' % ano,
                    'uso_curto': 'venderam em %d' % ano, 'uso_um': 'vendeu em %d' % ano},
        'colunas': ['Filial', 'Fornecedor', 'Nome', 'CNPJ ou CPF', 'Município', 'Simples', 'Contribuinte', 'Produtor rural',
                    'Inscrição estadual', 'Ded. ICMS no PIS/COFINS', 'O que falta', 'Compras no ano'],
        'fmt': ['t', 't', 't', 't', 't', 't', 't', 't', 't', 't', 't', 'rs'],
        'campos': [
            campo_cad('doc', 'CNPJ ou CPF', 'Identifica o fornecedor na nota e no crédito. Conta só os do Brasil.',
                      nac_forn, ch_f, falta_f, vendeu_forn),
            campo_cad('mun', 'Município', 'Local da operação; entra na NFS-e do serviço tomado.', nac_forn, ch_f,
                      falta_f, vendeu_forn),
            campo_cad('simples', 'Optante do Simples', 'Muda o crédito de IBS e CBS na compra a partir de %d.'
                      % (ano + 1), nac_forn, ch_f, falta_f, vendeu_forn),
            campo_cad('contrib', 'Contribuinte do ICMS', 'Decide a TES de entrada e o crédito de ICMS.', nac_forn,
                      ch_f, falta_f, vendeu_forn),
            campo_cad('rural', 'Produtor rural', 'Compra de produtor rural não contribuinte dá crédito presumido de '
                      'IBS e CBS. Conta só pessoa física.', pf_forn, ch_f, falta_f, vendeu_forn),
            campo_cad('ie', 'Inscrição estadual', 'Contribuinte do ICMS precisa da inscrição; sem ela o crédito de ICMS '
                      'da compra fica em risco. Conta só os contribuintes.', contrib_forn, ch_f, falta_f, vendeu_forn),
            campo_cad('dedpis', 'Dedução do ICMS no crédito de PIS/COFINS', 'Com "Nenhum", o crédito de PIS/COFINS da '
                      'compra inclui o ICMS, vedado desde 05/2023 (Lei 14.592). Conta só quem vendeu no ano com o ICMS '
                      'na base.', nac_forn, ch_f, falta_f, vendeu_forn, medida='em ordem'),
            campo_cad('pais', 'País (exterior)', 'O país e o país do Banco Central vão na nota de importação.',
                      ex_forn, ch_f, falta_f, vendeu_forn),
        ],
        'registros': []}
    for r in forn:
        k = ch_f(r)
        f = falta_f[k]
        ex = r['A2_EST'] == 'EX'
        c = compra_forn.get(k)
        rural = None
        if not ex:
            rural = PROD_RURAL.get(r['A2_INDRUR'], r['A2_INDRUR']) or ('vazio' if r['A2_TIPO'] == 'F' else None)
        cad['forn']['registros'].append(registro(
            [k[0], cod_loja(*k[1:]), r['A2_NOME'], None if ex else (fmt_doc(r['A2_CGC']) or 'vazio'),
             ('Exterior, país %s' % (r['A2_PAIS'] or 'vazio')) if ex else municipio(r['A2_EST'], r['A2_COD_MUN']),
             None if ex else SIMNAO.get(r['A2_SIMPNAC'], r['A2_SIMPNAC'] or 'vazio'),
             None if ex else SIMNAO.get(r['A2_CONTRIB'], r['A2_CONTRIB'] or 'vazio'), rural,
             None if ex else (r['A2_INSCR'] or ('vazia' if r['A2_CONTRIB'] == '1' else None)),
             None if ex else DEDBSPC.get(r['A2_DEDBSPC'], r['A2_DEDBSPC'] or 'vazia'),
             juntar(f) or 'completo', c or None], f, k in vendeu_forn, c or 0, k[0],
            ch=list(k), v=[r['A2_SIMPNAC'], r['A2_CONTRIB'], r['A2_INDRUR'], r['A2_INSCR'], r['A2_DEDBSPC']]))

    # ================= CLIENTES =================
    cli_ativos = [r for r in t['SA1'] if r['A1_MSBLQL'] != '1']

    def linha_cli(r, campo_txt):
        k = (r['A1_FILIAL'], r['A1_COD'], r['A1_LOJA'])
        c = compra_cli.get(k)
        return L(k[0], [cod_loja(*k[1:]), r['A1_NOME'], r['A1_EST'], campo_txt, c if c else None],
                 x=1 if k in comprou_cli else 0)

    ch_c = lambda r: (r['A1_FILIAL'], r['A1_COD'], r['A1_LOJA'])  # noqa: E731
    ente_cl = {(r['AI0_CODCLI'], r['AI0_LOJA']): r['AI0_ENTGOV'] for r in t['AI0']}  # AI0 compartilhada
    ente = {ch_c(r): ente_cl.get((r['A1_COD'], r['A1_LOJA']), '') for r in cli_ativos}
    orgao = {ch_c(r) for r in cli_ativos if r['A1_PESSOA'] == 'J' and r['A1_EST'] != 'EX'
             and (r['A1_TPESSOA'] == 'EP' or parece_orgao_publico(r['A1_NOME']))}
    zfm = {ch_c(r) for r in cli_ativos if r['A1_PESSOA'] == 'J' and (r['A1_EST'], r['A1_COD_MUN']) in ZONA_FRANCA}
    # Na Zona Franca o beneficio depende de para que o cliente compra (parecer de 30/12/2026, conhecimento/
    # reforma-regras.md 8.4): revenda/industrializacao (revenda ou contribuinte do ICMS) tem isencao de ICMS com
    # Suframa e internamento (Conv. ICM 65/88 e ICMS 134/19) e IBS/CBS zero em 2027 com Suframa (LC 214 art. 445);
    # uso proprio (clinica, consultorio, escola: consumidor final nao contribuinte) nao tem isencao de ICMS, e a
    # Suframa so passa a valer em 2027. O PIS/COFINS e zero pela Lei 10.996 art. 2 com ou sem Suframa.
    zfm_rev = set()
    for r in cli_ativos:
        k = ch_c(r)
        if k in zfm and (r['A1_TIPO'] == 'R' or r['A1_CONTRIB'] == '1'):
            zfm_rev.add(k)
    zfm_uso = zfm - zfm_rev

    def faltas_cli(r):
        cod = problema_codigo(r['A1_COD'], r['A1_LOJA'], ch_c(r) in rep_cli)
        if r['A1_EST'] == 'EX':
            f = cod
            if not r['A1_PAIS']:
                f.append(('pais', 'país vazio'))
            if not r['A1_CODPAIS']:
                f.append(('pais', 'país do Banco Central vazio'))
            if r['A1_TIPO'] != 'X':
                f.append(('tipo', 'cliente do exterior sem o tipo Exportação'))
            return f
        k = ch_c(r)
        f = cod + falta_doc(r['A1_CGC'], r['A1_PESSOA']) + falta_municipio(r['A1_EST'], r['A1_COD_MUN'])
        if not r['A1_CONTRIB']:
            f.append(('contrib', 'contribuinte em branco'))
        elif r['A1_CONTRIB'] == '1' and ie_vazia(r['A1_INSCR']):
            f.append(('ie', 'contribuinte sem inscrição estadual'))
        if k in zfm_rev and not r['A1_SUFRAMA']:
            f.append(('suframa', 'Suframa vazia (revenda ou contribuinte na Zona Franca)'))
        if k in orgao and not ente.get(k):
            f.append(('ente', 'ente governamental vazio'))
        if r['A1_TIPO'] == 'R' and r['A1_CONTRIB'] == '2':
            f.append(('tipo', 'revenda marcada como não contribuinte'))
        if r['A1_TIPO'] == 'L' and ie_vazia(r['A1_INSCR']) and not r['A1_INSCRUR']:
            f.append(('tipo', 'produtor rural sem inscrição estadual nem rural'))
        if r['A1_SUFRAMA']:
            if k not in zfm:
                f.append(('suframa', 'Suframa preenchida fora da Zona Franca e das Áreas de Livre Comércio'))
            if not r['A1_CALCSUF']:
                f.append(('suframa', 'Suframa sem a forma de cálculo do desconto'))
        return f

    falta_c = {ch_c(r): faltas_cli(r) for r in cli_ativos}
    linhas = [linha_cli(r, juntar(falta_c[ch_c(r)])) for r in cli_ativos if falta_c[ch_c(r)]]
    linhas.sort(key=lambda x: (-x['x'], -(x['c'][4] or 0), x['c'][0]))
    vs.append(V('c9', 'cli', 'warn', 'Cliente com cadastro incompleto', ['cliente', 'clientes'],
                ['Cliente', 'Nome', 'UF', 'O que falta', 'Compras no ano'], ['t', 't', 't', 't', 'rs'], linhas,
                'Clientes ativos com algum campo fiscal vazio ou inválido. No Brasil: CNPJ ou CPF (vazio, com dígito '
                'errado ou trocado entre pessoa física e jurídica), município (vazio ou fora da tabela de '
                'municípios), contribuinte do ICMS, inscrição estadual do contribuinte, tipo do cliente (revenda '
                'não contribuinte, produtor rural sem inscrição), Suframa da revenda ou contribuinte na Zona Franca e nas '
                'Áreas de Livre Comércio (ou preenchida fora delas, ou sem a forma de cálculo do desconto) e ente '
                'governamental do órgão público. No exterior: o país, o país do Banco Central e o tipo Exportação. '
                'O CNPJ alfanumérico já é aceito.',
                'O IBS municipal vai para o município de destino; contribuinte, Suframa e ente governamental mudam o '
                'imposto da nota; o documento e o país identificam o destinatário.',
                'Começar pelos que compraram no ano, do maior volume para o menor. Bloquear quem não compra mais em '
                'vez de completar.', 'Cadastro de Clientes', sufixo=' ativos',
                extras=[{'tipo': 'x', 'rotulo': 'compraram em %d' % ano}],
                link=['cad', 'cli', 'Abrir em Cadastros'],
                ok_texto='todo cliente ativo tem os campos fiscais preenchidos.'))

    linhas = ordena_valor([linha_cli(r, r['A1_INSCR'] or 'vazia') for r in cli_ativos
                           if r['A1_CONTRIB'] == '1' and ie_vazia(r['A1_INSCR'])])
    vs.append(V('c1', 'cli', 'warn', 'Contribuinte sem inscrição estadual', ['cliente', 'clientes'],
                ['Cliente', 'Nome', 'UF', 'Inscrição estadual', 'Compras no ano'], ['t', 't', 't', 't', 'rs'], linhas,
                'Cliente marcado como contribuinte do ICMS com inscrição estadual vazia ou ISENTO.',
                'A marcação decide a TES, a base do ICMS e o DIFAL. Contribuinte sem IE costuma ser consumidor final '
                'cadastrado errado.', 'Conferir no Sintegra. Sem IE ativa, marcar Contribuinte = Não.',
                'Cadastro de Clientes', sufixo=' ativos', extras=[{'tipo': 'x', 'rotulo': 'compraram em %d' % ano}],
                ok_texto='todo contribuinte ativo tem inscrição estadual.'))

    # k1 calculado aqui porque c2 e o mesmo dado por cliente
    k1_nf = {}
    for r in t['SD2']:
        if r['D2_DIFAL'] <= 0:
            continue
        c = cli.get((r['D2_FILIAL'], r['D2_CLIENTE'], r['D2_LOJA']))
        if not c or c['A1_CONTRIB'] != '1' or ie_vazia(c['A1_INSCR']):
            continue
        k = (r['D2_FILIAL'], r['D2_DOC'], r['D2_SERIE'])
        e = k1_nf.setdefault(k, {'cli': c, 'uf': r['D2_EST'] or c['A1_EST'], 'difal': 0.0, 'data': r['D2_EMISSAO']})
        e['difal'] += r['D2_DIFAL']
    por_cli = {}
    por_fin = defaultdict(float)
    for (fil, doc, serie), e in k1_nf.items():
        c = e['cli']
        kc = (c['A1_FILIAL'], c['A1_COD'], c['A1_LOJA'])
        p = por_cli.setdefault(kc, {'cli': c, 'difal': 0.0, 'nfs': 0})
        p['difal'] += e['difal']
        p['nfs'] += 1
        por_fin[TIPO_CLI.get(c['A1_TIPO'], c['A1_TIPO'])] += e['difal']
    linhas = [L(fil, [cod_loja(cod, loja), p['cli']['A1_NOME'], p['cli']['A1_EST'],
                      TIPO_CLI.get(p['cli']['A1_TIPO'], p['cli']['A1_TIPO']), p['difal']], n=p['difal'])
              for (fil, cod, loja), p in por_cli.items()]
    linhas.sort(key=lambda x: -x['n'])
    vs.append(V('c2', 'cli', 'warn', 'Contribuinte com DIFAL pago pela Gnatus', ['cliente', 'clientes'],
                ['Cliente', 'Nome', 'UF', 'Finalidade', 'DIFAL no ano'], ['t', 't', 't', 't', 'rs'], linhas,
                'Clientes contribuintes, com inscrição estadual, em notas de %d em que a Gnatus recolheu DIFAL.' % ano,
                'Ou o cadastro está errado e o cliente é consumidor final não contribuinte, ou o DIFAL foi pago sem '
                'ser devido. É o cadastro que decide se o valor volta.',
                'Conferir primeiro o cadastro destes clientes. As notas estão em Créditos e impostos.',
                'Cadastro de Clientes', valor=True, link=['cred', 'k1', 'Ver as notas em Créditos e impostos'],
                ok_texto='nenhum cliente contribuinte teve DIFAL recolhido pela Gnatus no ano.'))

    # c8: orgao publico sem ente governamental
    ped_gov = len(t.get('SC5_GOV', []))
    linhas = [linha_cli(r, ENTE_GOV.get(ente.get(ch_c(r)), 'vazio')) for r in cli_ativos
              if ch_c(r) in orgao and not ente.get(ch_c(r))]
    for ln in linhas:
        ln['n'] = round(ln['c'][4] or 0, 2)
    linhas.sort(key=lambda x: (-x['x'], -(x['c'][4] or 0), x['c'][0]))
    vs.append(V('c8', 'cli', 'warn', 'Órgão público sem ente governamental', ['cliente', 'clientes'],
                ['Cliente', 'Nome', 'UF', 'Ente governamental', 'Compras no ano'], ['t', 't', 't', 't', 'rs'],
                linhas,
                'Clientes pessoa jurídica ativos cujo nome indica órgão público (prefeitura, secretaria, fundo '
                'municipal, universidade federal e outros) sem o Ente Governamental no Complemento do Cliente. O '
                'nome é só um indício.',
                'Na reforma, a venda para órgão público tem tratamento próprio: a nota informa o tipo de ente e a '
                'operação governamental, e o IBS e a CBS têm redutor de alíquota. O Protheus lê o ente do '
                'Complemento do Cliente e a operação do pedido de venda. %s'
                % ('Nenhum pedido de %d tem a Operação Governamental preenchida.' % ano if not ped_gov else
                   '%s pedidos de %d têm a Operação Governamental preenchida.' % (mil(ped_gov), ano)),
                'O Fiscal confirma quem é órgão público. Para cada um, preencher o Ente Governamental (União, '
                'estado, Distrito Federal, município ou consórcio público) no Complemento do Cliente e, nos pedidos '
                'para eles, a Operação Governamental.', 'Complemento do Cliente', sufixo=' com nome de órgão público',
                valor=True, valor_prefixo='vendas', extras=[{'tipo': 'x', 'rotulo': 'compraram em %d' % ano}],
                ok_texto='todo cliente com nome de órgão público tem o ente governamental.'))

    # c7: revenda ou contribuinte do ICMS na Zona Franca / Area de Livre Comercio sem Suframa
    MUNICIPIOS_ZF = ('Manaus, Itacoatiara, Rio Preto da Eva, Presidente Figueiredo ou numa Área de Livre Comércio '
                     '(Tabatinga, Guajará-Mirim, Boa Vista, Bonfim, Macapá, Santana, Brasiléia, Epitaciolândia e '
                     'Cruzeiro do Sul)')

    def linha_zf(r, k, com_ie):
        c = compra_cli.get(k)
        cels = [cod_loja(*k[1:]), r['A1_NOME'], '%s/%s' % (ZONA_FRANCA[(r['A1_EST'], r['A1_COD_MUN'])], r['A1_EST']),
                TIPO_CLI.get(r['A1_TIPO'], r['A1_TIPO'] or 'vazio')]
        if com_ie:
            cels.append(r['A1_INSCR'] if r['A1_CONTRIB'] == '1' else 'não contribuinte')
        cels.append(c if c else None)
        return L(k[0], cels, n=c or 0, x=1 if k in comprou_cli else 0)

    linhas = [linha_zf(r, ch_c(r), True) for r in cli_ativos if ch_c(r) in zfm_rev and not r['A1_SUFRAMA']]
    linhas.sort(key=lambda x: (-x['x'], -(x['c'][5] or 0), x['c'][0]))
    vs.append(V('c7', 'cli', 'warn', 'Revenda da Zona Franca sem inscrição Suframa', ['cliente', 'clientes'],
                ['Cliente', 'Nome', 'Município', 'Tipo', 'Inscrição estadual', 'Compras no ano'],
                ['t', 't', 't', 't', 't', 'rs'], linhas,
                'Revendas e demais contribuintes do ICMS (pessoa jurídica com inscrição estadual) ativos em ' +
                MUNICIPIOS_ZF + ' sem a inscrição Suframa no cadastro. Clínica e consumidor final ficam na '
                'verificação ao lado, porque o benefício deles é outro.',
                'Quem compra para revender ou industrializar na Zona Franca tem direito, com a inscrição Suframa e o '
                'internamento da mercadoria, à isenção do ICMS com o desconto no preço e, a partir de 2027, ao IBS e à '
                'CBS a alíquota zero. O PIS e a COFINS já são alíquota zero pela lei na venda para a Zona Franca, com '
                'ou sem Suframa (nas Áreas de Livre Comércio, não para atacadista ou varejista do lucro real). Sem a '
                'inscrição no cadastro, a Gnatus fatura como venda comum: ICMS de 7% e PIS/COFINS cheios. Se o cliente '
                'tem a inscrição ativa, saiu imposto que não devia; se não tem, uma revenda sem Suframa na Zona Franca '
                'é raro e vale conferir o tipo do cliente.',
                'Consultar o CNPJ no cadastro da Suframa (Cadsuf). Com inscrição ativa: preencher a Suframa e a forma '
                'de cálculo do desconto no cadastro, usar a TES da Zona Franca nas próximas vendas e o Fiscal avalia '
                'recuperar o ICMS e o PIS/COFINS das vendas do ano. Sem inscrição: nada a corrigir na Suframa; conferir '
                'se o cliente é mesmo revenda ou contribuinte, e o comercial avisa que em 2027 ele só compra sem IBS e '
                'CBS com a inscrição.', 'Cadastro de Clientes', sufixo=' ativos',
                valor=True, valor_prefixo='vendas', extras=[{'tipo': 'x', 'rotulo': 'compraram em %d' % ano}],
                ok_texto='toda revenda e todo contribuinte ativo da Zona Franca tem a inscrição Suframa.'))

    # c10: clinica, consultorio, escola (consumidor final nao contribuinte) na Zona Franca sem Suframa
    linhas = [linha_zf(r, ch_c(r), False) for r in cli_ativos if ch_c(r) in zfm_uso and not r['A1_SUFRAMA']]
    linhas.sort(key=lambda x: (-x['x'], -(x['c'][4] or 0), x['c'][0]))
    vs.append(V('c10', 'cli', 'info', 'Clínica ou consumidor final da Zona Franca sem Suframa', ['cliente', 'clientes'],
                ['Cliente', 'Nome', 'Município', 'Tipo', 'Compras no ano'], ['t', 't', 't', 't', 'rs'], linhas,
                'Pessoas jurídicas de ' + MUNICIPIOS_ZF + ' que compram para uso próprio (clínica, consultório, '
                'hospital, escola: consumidor final, não contribuinte do ICMS) sem inscrição Suframa no cadastro.',
                'Para uso próprio não há isenção de ICMS na Zona Franca: a venda sai certa com ICMS de 7% e o DIFAL pago '
                'pela Gnatus, com ou sem Suframa. Suframa vazia aqui não é erro de cadastro. Hoje a inscrição não muda '
                'o imposto: o PIS e a COFINS já são alíquota zero pela lei na venda para consumo na Zona Franca, com ou '
                'sem Suframa (a Gnatus destaca os dois nessas vendas: tema para o Fiscal). A partir de 2027 a inscrição '
                'passa a valer: o IBS e a CBS ficam a zero só para o cliente com Suframa, e a clínica pode se '
                'inscrever mesmo sem inscrição estadual.',
                'Nada a corrigir no cadastro. Se o cliente informar a inscrição Suframa, preencher e passar a vender com '
                'o benefício. Vale avisar o comercial: em 2027 a clínica com inscrição compra sem IBS e CBS, e a sem '
                'inscrição paga os dois por inteiro.', 'Cadastro de Clientes', sufixo=' ativos',
                valor=True, valor_prefixo='vendas', extras=[{'tipo': 'x', 'rotulo': 'compraram em %d' % ano}],
                ok_texto='toda clínica e todo consumidor final da Zona Franca tem a inscrição Suframa.'))

    linhas = ordena_valor([linha_cli(r, 'em branco') for r in cli_ativos if not r['A1_CONTRIB']])
    vs.append(V('c3', 'cli', 'warn', 'Contribuinte do ICMS em branco', ['cliente', 'clientes'],
                ['Cliente', 'Nome', 'UF', 'Contribuinte hoje', 'Compras no ano'], ['t', 't', 't', 't', 'rs'], linhas,
                'Cliente ativo sem a marcação de contribuinte.',
                'Sem ela, a TES e o DIFAL dependem do que o vendedor escolher no pedido.',
                'Conferir no Sintegra e marcar Sim ou Não.', 'Cadastro de Clientes', sufixo=' ativos',
                extras=[{'tipo': 'x', 'rotulo': 'compraram em %d' % ano}],
                ok_texto='todo cliente ativo tem a marcação de contribuinte.'))
    nac_cli = [r for r in cli_ativos if r['A1_EST'] != 'EX']
    linhas = ordena_valor([linha_cli(r, 'vazio') for r in nac_cli if not r['A1_CGC']])
    vs.append(V('c4', 'cli', 'info', 'Cliente sem CNPJ ou CPF', ['cliente', 'clientes'],
                ['Cliente', 'Nome', 'UF', 'Documento hoje', 'Compras no ano'], ['t', 't', 't', 't', 'rs'], linhas,
                'Cliente brasileiro ativo sem documento.', 'Não muda valor hoje; impede a primeira nota.',
                'Bloquear quem não compra mais e completar os demais.', 'Cadastro de Clientes', sufixo=' ativos',
                extras=[{'tipo': 'x', 'rotulo': 'compraram em %d' % ano}],
                ok_texto='todo cliente brasileiro ativo tem CNPJ ou CPF.'))
    linhas = ordena_valor([linha_cli(r, 'vazio') for r in nac_cli if not r['A1_COD_MUN']])
    vs.append(V('c5', 'cli', 'info', 'Cliente sem município', ['cliente', 'clientes'],
                ['Cliente', 'Nome', 'UF', 'Município hoje', 'Compras no ano'], ['t', 't', 't', 't', 'rs'], linhas,
                'Cliente brasileiro ativo sem o código do município.',
                'O IBS municipal vai para o município de destino. Sem ele, a primeira nota não fecha.',
                'Preencher o município ou bloquear o cliente.', 'Cadastro de Clientes', sufixo=' ativos',
                extras=[{'tipo': 'x', 'rotulo': 'compraram em %d' % ano}],
                ok_texto='todo cliente brasileiro ativo tem município.'))
    linhas, perfis = cobertura('2', 'clientes')
    vs.append(V('c6', 'cli', 'warn', 'Cliente coberto pelas regras de IBS e CBS', ['regra', 'regras'],
                ['Filial', 'Tributo', 'Perfis de participante', 'Situação', 'Alcance'], ['t'] * 5, linhas,
                'Se as regras vigentes de IBS e CBS alcançam todo cliente pelo perfil de participante TODOS.',
                'Cliente fora do perfil sai sem IBS e CBS na nota.',
                'Incluir o cliente TODOS no perfil de participante da regra.',
                'Configurador de Tributos > Perfis > Participante', sufixo=' sem o cliente TODOS',
                ok_texto='todo cliente entra nas regras pelo perfil TODOS (%s).' % (', '.join(sorted(perfis)) or '-')))

    # visao Cadastros: clientes
    contrib_cli = [r for r in nac_cli if r['A1_CONTRIB'] == '1']
    zfm_cli = [r for r in cli_ativos if ch_c(r) in zfm]
    suf_cli = [r for r in cli_ativos if ch_c(r) in zfm_rev or r['A1_SUFRAMA']]
    org_cli = [r for r in cli_ativos if ch_c(r) in orgao]
    ex_cli = [r for r in cli_ativos if r['A1_EST'] == 'EX']
    cad['cli'] = {
        'titulo': 'Clientes', 'unidade': ['cliente', 'clientes'], 'rotina': 'Cadastro de Clientes',
        'escopo': 'Clientes ativos, com os campos que pesam no IBS e na CBS.',
        'rotulos': {'incompletos': 'Com cadastro incompleto', 'uso': 'Só os que compraram em %d' % ano,
                    'uso_curto': 'compraram em %d' % ano, 'uso_um': 'comprou em %d' % ano},
        'colunas': ['Filial', 'Cliente', 'Nome', 'Tipo', 'CNPJ ou CPF', 'Município', 'Contribuinte', 'Inscrição estadual',
                    'Suframa', 'Ente governamental', 'O que falta', 'Compras no ano'],
        'fmt': ['t', 't', 't', 't', 't', 't', 't', 't', 't', 't', 't', 'rs'],
        'campos': [
            campo_cad('doc', 'CNPJ ou CPF', 'Identifica o destinatário na nota. Conta só os do Brasil.', nac_cli,
                      ch_c, falta_c, comprou_cli),
            campo_cad('mun', 'Município', 'O IBS municipal vai para o município de destino.', nac_cli, ch_c, falta_c,
                      comprou_cli),
            campo_cad('tipo', 'Tipo do cliente', 'Consumidor final, revenda, produtor rural, solidário ou exportação: '
                      'decide a TES, o DIFAL e o destino da nota. Aponta revenda não contribuinte, produtor rural sem '
                      'inscrição e cliente do exterior sem o tipo Exportação.', cli_ativos, ch_c, falta_c, comprou_cli,
                      medida='em ordem'),
            campo_cad('contrib', 'Contribuinte do ICMS', 'Decide a TES, a base do ICMS e o DIFAL.', nac_cli, ch_c,
                      falta_c, comprou_cli),
            campo_cad('ie', 'Inscrição estadual', 'Contribuinte sem inscrição costuma ser consumidor final cadastrado '
                      'errado. Conta só os contribuintes.', contrib_cli, ch_c, falta_c, comprou_cli),
            campo_cad('suframa', 'Suframa', 'Benefício da Zona Franca e das Áreas de Livre Comércio. Conta a revenda '
                      'e o contribuinte do ICMS nesses municípios (clínica e consumidor final não precisam da '
                      'inscrição) e quem tem Suframa preenchida fora deles ou sem a forma de cálculo do desconto.',
                      suf_cli, ch_c, falta_c, comprou_cli, medida='em ordem'),
            campo_cad('ente', 'Ente governamental', 'Venda a órgão público tem tratamento próprio na reforma. Conta '
                      'só os clientes com nome de órgão público.', org_cli, ch_c, falta_c, comprou_cli),
            campo_cad('pais', 'País (exterior)', 'O país e o país do Banco Central vão na nota de exportação.',
                      ex_cli, ch_c, falta_c, comprou_cli),
        ],
        'registros': []}
    for r in cli_ativos:
        k = ch_c(r)
        f = falta_c[k]
        ex = r['A1_EST'] == 'EX'
        c = compra_cli.get(k)
        contrib = r['A1_CONTRIB']
        cod_ente = ente.get(k)
        cad['cli']['registros'].append(registro(
            [k[0], cod_loja(*k[1:]), r['A1_NOME'], TIPO_CLI.get(r['A1_TIPO'], r['A1_TIPO'] or 'vazio'),
             None if ex else (fmt_doc(r['A1_CGC']) or 'vazio'),
             ('Exterior, país %s' % (r['A1_PAIS'] or 'vazio')) if ex else municipio(r['A1_EST'], r['A1_COD_MUN']),
             None if ex else SIMNAO.get(contrib, contrib or 'vazio'),
             r['A1_INSCR'] or ('vazia' if contrib == '1' else None),
             r['A1_SUFRAMA'] or ('vazia' if k in zfm else None),
             ENTE_GOV.get(cod_ente, cod_ente) if cod_ente else ('vazio' if k in orgao else None),
             juntar(f) or 'completo', c or None], f, k in comprou_cli, c or 0, k[0],
            ch=list(k), v=[contrib, r['A1_INSCR'], r['A1_SUFRAMA'], cod_ente or '', r['A1_TIPO']]))

    # ================= REGRAS FISCAIS =================
    linhas = []
    fim_min = ''
    for fil in filiais_regra:
        for trib, nome in TRIB_NOME.items():
            regs = [r for r in r_ibscbs if r['F2B_FILIAL'] == fil and r['F2B_TRIB'] == trib and r['F2B_STATUS'] == '2']
            if any(vigente_em(r, corte) for r in regs):
                continue
            if not regs:
                linhas.append(L(fil, ['-', nome, fil, None, 'sem regra aprovada']))
                continue
            por_regra = {}
            for r in regs:
                p = por_regra.setdefault(r['F2B_REGRA'], r)
                if r['F2B_VIGFIM'] > p['F2B_VIGFIM']:
                    por_regra[r['F2B_REGRA']] = r
            for cod, r in sorted(por_regra.items()):
                fim = r['F2B_VIGFIM']
                if fim and (not fim_min or fim < fim_min):
                    fim_min = fim
                linhas.append(L(fil, [cod, nome, fil, aliq.get(r['F2B_RALIQ']),
                                      ('até ' + data_br(fim)) if fim else 'sem fim']))
    aviso = None
    if linhas and fim_min:
        dfim = dt.date(int(fim_min[:4]), int(fim_min[4:6]), int(fim_min[6:8]))
        dias = (dfim - agora.date()).days
        nfil = len({x['f'] for x in linhas})
        if dias >= 0:
            inicio = 'Falta 1 dia.' if dias == 1 else ('Vence hoje.' if dias == 0 else 'Faltam %d dias.' % dias)
            aviso = {'dias': dias, 'titulo': inicio,
                     'texto': 'As regras de CBS e IBS de %d filia%s vencem em %s e nenhuma regra começa em 01/01/%d. '
                              'Sem regra nova, a nota de %d sai sem o grupo IBS/CBS.'
                              % (nfil, 'l' if nfil == 1 else 'is', data_br(fim_min), ano + 1, ano + 1)}
        else:
            aviso = {'dias': dias, 'titulo': 'Regras vencidas.',
                     'texto': 'As regras de CBS e IBS de %d filia%s venceram em %s. As notas emitidas desde então '
                              'saem sem o grupo IBS/CBS.' % (nfil, 'l' if nfil == 1 else 'is', data_br(fim_min))}
    vs.append(V('r1', 'regras', 'crit', 'Regras de CBS e IBS sem vigência em %d' % (ano + 1), ['regra', 'regras'],
                ['Regra', 'Tributo', 'Filial', 'Alíquota', 'Vigência'], ['t', 't', 't', 'pct', 't'], linhas,
                'Regras aprovadas de CBS, IBS estadual e IBS municipal que não valem em 01/01/%d, por filial e '
                'tributo.' % (ano + 1),
                'Sem regra vigente, a nota de 01/01/%d sai sem o grupo IBS/CBS. Em 2027 a CBS passa a valer inteira, '
                'então as alíquotas também mudam.' % (ano + 1),
                'O Fiscal confirma as alíquotas de %d. Criar as regras novas com início em 01/01/%d, testar uma nota '
                'na base TESTE e só então aprovar.' % (ano + 1, ano + 1),
                'Configurador de Tributos > Regras Tributárias',
                extras=[{'tipo': 'distinto', 'col': 2, 'rotulo': 'filiais'}],
                ok_texto='toda filial tem regra de CBS, IBS estadual e IBS municipal valendo em 01/01/%d.' % (ano + 1)))

    pis = [r for r in regras if r['F2B_TRIB'] in ('PIS', 'COF') and r['F2B_STATUS'] == '2' and not r['F2B_VIGFIM']]
    grp = {}
    for r in pis:
        g = grp.setdefault((r['F2B_FILIAL'], r['F2B_REGRA'], r['F2B_TRIB']), {'n': 0, 'ini': r['F2B_VIGINI']})
        g['n'] += 1
        g['ini'] = min(g['ini'], r['F2B_VIGINI'])
    linhas = [L(fil, [reg, 'PIS' if trib == 'PIS' else 'COFINS', fil, g['ini'], g['n']])
              for (fil, reg, trib), g in sorted(grp.items())]
    vs.append(V('r2', 'regras', 'warn', 'PIS e COFINS sem fim de vigência', ['regra', 'regras'],
                ['Regra', 'Tributo', 'Filial', 'Início', 'Linhas sem fim'], ['t', 't', 't', 'd', 'int'], linhas,
                'Regras aprovadas de PIS e COFINS sem data final.',
                'A Emenda Constitucional 132 extingue PIS e COFINS em 2027, quando a CBS entra inteira. Regra sem fim '
                'continua calculando o tributo extinto.',
                'O Fiscal confirma a data. Por fim de vigência em 31/12/%d e revisar as TES que ainda calculam PIS e '
                'COFINS.' % ano, 'Configurador de Tributos > Regras Tributárias',
                ok_texto='toda regra de PIS e COFINS tem fim de vigência.'))

    classes = defaultdict(list)
    for r in r_ibscbs:
        if r['F2B_STATUS'] == '2':
            classes[cct(r)[0]].append(r)
    linhas = []
    if len(classes) == 1:
        vistos = set()
        for r in sorted(r_ibscbs, key=lambda x: (x['F2B_FILIAL'], x['F2B_REGRA'])):
            k = (r['F2B_FILIAL'], r['F2B_REGRA'])
            if r['F2B_STATUS'] != '2' or k in vistos:
                continue
            vistos.add(k)
            c, s = cct(r)
            linhas.append(L(r['F2B_FILIAL'], [r['F2B_REGRA'], TRIB_NOME[r['F2B_TRIB']], r['F2B_FILIAL'],
                                              '%s / CST %s' % (c or '-', s or '-'), r['F2B_PERFPR']]))
    vs.append(V('r3', 'regras', 'warn', 'Uma só classificação para todos os produtos', ['regra', 'regras'],
                ['Regra', 'Tributo', 'Filial', 'Classificação / CST', 'Perfil de produto'], ['t'] * 5, linhas,
                'Todas as regras de IBS e CBS apontam para a mesma escrituração (Classificação Tributária e CST).',
                'Qualquer produto ou operação com redução, isenção ou diferimento sai como tributação integral.',
                'Criar escriturações por grupo de produto e de operação depois da decisão do Fiscal sobre os '
                'equipamentos de saúde.', 'Configurador de Tributos > Regras Tributárias',
                link=['prod', 'p1', 'Ver equipamentos de saúde'],
                ok_texto='as regras de IBS e CBS usam %d classificações: %s.' % (len(classes),
                                                                                ', '.join(sorted(classes)))))

    dup = defaultdict(list)
    for r in regras:
        if r['F2B_TRIB'] in TRIB_NOME or r['F2B_TRIB'] == 'ISFED':
            k = tuple(r[c] for c in ('F2B_FILIAL', 'F2B_REGRA', 'F2B_TRIB', 'F2B_PERFOP', 'F2B_PERFPR', 'F2B_PERFPA',
                                     'F2B_PEROD', 'F2B_VIGINI', 'F2B_VIGFIM', 'F2B_STATUS', 'F2B_RALIQ', 'F2B_CODESC'))
            dup[k].append(r)
    linhas = [L(k[0], [k[1], TRIB_NOME.get(k[2], k[2]), k[0], k[3], len(rs)])
              for k, rs in sorted(dup.items()) if len(rs) > 1]
    vs.append(V('r4', 'regras', 'info', 'Regra de IBS ou CBS repetida', ['caso', 'casos'],
                ['Regra', 'Tributo', 'Filial', 'Perfil de operação', 'Linhas iguais'], ['t', 't', 't', 't', 'int'],
                linhas, 'A mesma regra aparece mais de uma vez com os mesmos perfis e a mesma vigência.',
                'Não muda o calculo, mas confunde a auditoria.', 'Excluir a linha repetida.',
                'Configurador de Tributos > Regras Tributárias', ok_texto='nenhuma regra de IBS ou CBS repetida.'))

    tem_is = any(r['F2E_TRIB'] == 'ISFED' for r in t['F2E'])
    regras_is = [r for r in regras if r['F2B_TRIB'] == 'ISFED']
    linhas = [L('', ['ISFED', 'Imposto Seletivo', 'todas', 'nenhuma regra', 'confirmar com o Fiscal'])] \
        if tem_is and not regras_is else []
    vs.append(V('r5', 'regras', 'info', 'Imposto Seletivo sem regra', ['tributo', 'tributos'],
                ['Tributo', 'Nome', 'Filiais', 'Regras', 'Próximo passo'], ['t'] * 5, linhas,
                'O tributo Imposto Seletivo existe no Configurador, sem nenhuma regra.',
                'Se algum produto estiver na lista do Imposto Seletivo, a nota de %d sai sem ele.' % (ano + 1),
                'O Fiscal confirma que nenhum produto da Gnatus está na lista.',
                'Configurador de Tributos > Regras Tributárias',
                ok_texto=('o Imposto Seletivo tem %d regras.' % len(regras_is)) if regras_is
                else 'o Imposto Seletivo não está cadastrado no Configurador.'))

    perfop = {r['F2B_PERFOP'] for r in r_ibscbs if r['F2B_STATUS'] == '2'}
    cfops = {r['F23_CFOP'] for r in t['F23'] if r['F23_CODIGO'] in perfop}
    usados = {}
    for r in t['SD2']:
        k = (r['D2_FILIAL'], r['D2_CF'], 'Saída')
        u = usados.setdefault(k, {'nfs': set(), 'v': 0.0})
        u['nfs'].add(r['D2_DOC'] + r['D2_SERIE'])
        u['v'] += r['D2_TOTAL']
    for r in t['SD1']:
        k = (r['D1_FILIAL'], r['D1_CF'], 'Entrada')
        u = usados.setdefault(k, {'nfs': set(), 'v': 0.0})
        u['nfs'].add(r['D1_DOC'] + r['D1_SERIE'] + r['D1_FORNECE'])
        u['v'] += r['D1_TOTAL']
    linhas = [L(fil, [cf, tipo, fil, len(u['nfs']), u['v']]) for (fil, cf, tipo), u in sorted(usados.items())
              if cf and cf not in cfops]
    linhas.sort(key=lambda x: -x['c'][4])
    vs.append(V('r6', 'regras', 'warn', 'Perfil de operação cobre os CFOPs usados', ['CFOP', 'CFOPs'],
                ['CFOP', 'Movimento', 'Filial', 'Notas no ano', 'Valor dos itens'], ['t', 't', 't', 'int', 'rs'],
                linhas,
                'Se todo CFOP usado nas notas de %d está no perfil de operação das regras de IBS e CBS.' % ano,
                'CFOP fora do perfil sai sem IBS e CBS.', 'Incluir o CFOP no perfil de operação da regra.',
                'Configurador de Tributos > Perfis > Operação', sufixo=' fora do perfil',
                ok_texto='os %s CFOPs dos perfis cobrem todos os CFOPs usados no ano.' % mil(len(cfops))))

    # ---------------- TES: coerencia do que vai para o SPED e para a EFD-Contribuicoes ----------------
    uso_tes = defaultdict(lambda: {'q': 0, 'v': 0.0})
    for r in t['SD2']:
        u = uso_tes[(r['D2_FILIAL'], r['D2_TES'])]
        u['q'] += 1
        u['v'] += r['D2_TOTAL']
    for r in t['SD1']:
        u = uso_tes[(r['D1_FILIAL'], r['D1_TES'])]
        u['q'] += 1
        u['v'] += r['D1_TOTAL']

    def num(c):
        c = (c or '').strip()
        return int(c) if c.isdigit() else None

    def linha_tes(r, achado):
        u = uso_tes.get((r['F4_FILIAL'], r['F4_CODIGO']), {'q': 0, 'v': 0.0})
        return L(r['F4_FILIAL'], ['%s %s' % (r['F4_CODIGO'], r['F4_TEXTO']), 'Entrada' if r['F4_TIPO'] == 'E'
                                  else 'Saída', r['F4_FILIAL'], achado, u['q'] or None, u['v'] or None],
                 q=1, n=u['v'])

    tes_ativas = [r for r in t['SF4'] if r['F4_CODIGO'] and r['F4_MSBLQL'] != '1' and r['F4_TIPO'] in ('E', 'S')]
    linhas = []
    for r in tes_ativas:
        ent = r['F4_TIPO'] == 'E'
        achados = []
        ipi = num(r['F4_CTIPI'])
        if ipi is not None and ((ent and ipi >= 50) or (not ent and ipi < 50)):
            achados.append('IPI %s' % r['F4_CTIPI'].strip())
        pis = num(r['F4_CSTPIS'])
        cof = num(r['F4_CSTCOF'])
        if pis is not None and ((ent and pis < 50) or (not ent and pis >= 50)):
            achados.append('PIS %s' % r['F4_CSTPIS'].strip())
        if cof is not None and ((ent and cof < 50) or (not ent and cof >= 50)):
            achados.append('COFINS %s' % r['F4_CSTCOF'].strip())
        cf = (r['F4_CF'] or '').strip()
        if cf and ((ent and cf[0] not in '123') or (not ent and cf[0] not in '567')):
            achados.append('CFOP %s' % cf)
        if achados:
            linhas.append(linha_tes(r, ('código de saída: ' if ent else 'código de entrada: ') + ', '.join(achados)))
    linhas.sort(key=lambda x: (-x['n'], x['c'][0]))
    vs.append(V('r7', 'regras', 'warn', 'TES com código do lado errado', ['TES', 'TES'],
                ['TES', 'Tipo', 'Filial', 'O que está trocado', 'Itens no ano', 'Valor no ano'],
                ['t', 't', 't', 't', 'int', 'rs'], linhas,
                'TES ativas de entrada com CST ou CFOP de saída, ou o contrário, no IPI, no PIS e na COFINS. '
                'Entrada usa CST de IPI de 00 a 49 e de PIS/COFINS de 50 a 99; saída usa os outros.',
                'O CST e o CFOP da TES vão para o SPED Fiscal e para a EFD-Contribuições. Código do lado errado '
                'dá erro no validador da Receita ou escrituração errada. Na reforma, a TES continua decidindo a '
                'escrituração do item.',
                'O Fiscal escolhe o código certo e a TI corrige a TES. Para notas já escrituradas, o Fiscal avalia '
                'se retifica o período.', 'Cadastro de TES', sufixo=' ativas',
                ok_texto='toda TES ativa usa CST e CFOP do lado certo.'))

    linhas = []
    for r in tes_ativas:
        ent = r['F4_TIPO'] == 'E'
        cst = num(r['F4_CSTPIS'])
        if cst is None:
            continue
        # 1=Credita, 2=Debita e 4=Calcula geram valor no item; 3=Nao calcula e PIS/COFINS 4=Nao considera, nao
        # (a importacao fica de fora: o PIS/COFINS-Importacao vem do Easy Import, nao da TES)
        calcula = r['F4_PISCOF'] in ('1', '2', '3') and r['F4_PISCRED'] in ('1', '2', '4')
        cf = (r['F4_CF'] or '').strip()
        achado = ''
        if ent and 50 <= cst <= 56 and not calcula and not cf.startswith('3'):
            achado = 'CST %02d é de crédito, mas a TES não calcula PIS e COFINS' % cst
        elif ent and (70 <= cst <= 75 or cst in (98, 99)) and calcula and r['F4_PISCRED'] == '1':
            achado = 'TES credita, mas o CST %02d é de operação sem crédito' % cst
        elif not ent and cst in (1, 2, 3) and not calcula:
            achado = 'CST %02d é de saída tributada, mas a TES não calcula PIS e COFINS' % cst
        elif not ent and cst in (7, 8, 9) and calcula:
            achado = 'TES calcula PIS e COFINS, mas o CST %02d é de saída sem tributação' % cst
        if achado:
            linhas.append(linha_tes(r, achado))
    linhas.sort(key=lambda x: (-x['n'], x['c'][0]))
    vs.append(V('r8', 'regras', 'warn', 'PIS e COFINS: cálculo e CST em contradição', ['TES', 'TES'],
                ['TES', 'Tipo', 'Filial', 'Contradição', 'Itens no ano', 'Valor no ano'],
                ['t', 't', 't', 't', 'int', 'rs'], linhas,
                'TES ativas em que o CST de PIS e COFINS diz uma coisa e o cálculo da TES faz outra.',
                'CST de crédito sem crédito calculado é crédito de PIS e COFINS que ficou para trás; crédito com '
                'CST de operação sem crédito é inconsistência na EFD-Contribuições. Créditos de PIS e COFINS '
                'não aproveitados ainda podem ser recuperados dentro do prazo de 5 anos.',
                'O Fiscal decide se a operação dá crédito; a TI acerta o CST ou o cálculo na TES. Se o crédito '
                'era devido, levantar o valor do período.', 'Cadastro de TES', sufixo=' ativas',
                ok_texto='em toda TES ativa o CST de PIS e COFINS combina com o cálculo.'))

    ext = defaultdict(lambda: {'nfs': set(), 'v': 0.0})
    for r in t['SD2']:
        if r['D2_CF'] == '7949':
            g = ext[(r['D2_FILIAL'], r['D2_TES'])]
            g['nfs'].add(r['D2_DOC'] + r['D2_SERIE'])
            g['v'] += r['D2_TOTAL']
    linhas = []
    for (fil, cod), g in sorted(ext.items(), key=lambda x: -x[1]['v']):
        f4 = tes.get((fil, cod)) or {}
        linhas.append(L(fil, ['%s %s' % (cod, f4.get('F4_TEXTO', '')), fil, len(g['nfs']), g['v']],
                        q=len(g['nfs']), n=g['v']))
    vs.append(V('r9', 'regras', 'info', 'Saída para o exterior no CFOP 7949', ['nota', 'notas'],
                ['TES', 'Filial', 'Notas no ano', 'Valor'], ['t', 't', 'int', 'rs'], linhas,
                'Notas para o exterior emitidas no CFOP 7949, que é o de "outra saída" não especificada.',
                'Venda para o exterior tem CFOP próprio: 7101 para produção do estabelecimento e 7102 para revenda. '
                'Na reforma, a exportação é imune de IBS e CBS, e a regra do Configurador reconhece a operação '
                'pelo CFOP.',
                'O Fiscal confirma se essas notas são venda. Se forem, trocar o CFOP da TES ou criar uma TES de '
                'exportação.', 'Cadastro de TES', sufixo=' em %d' % ano, valor=True,
                ok_texto='nenhuma saída para o exterior no CFOP 7949.'))

    # ---------------- Classificacao, XML e pacote da reforma ----------------
    virada = '%d0101' % (ano + 1)
    ckb_ok = {r['CKB_CSTCCT'] for r in t['CKB']
              if (not r['CKB_DTINI'] or r['CKB_DTINI'] <= virada) and (not r['CKB_DTFIM'] or r['CKB_DTFIM'] >= virada)}
    linhas = []
    vistos = set()
    for r in sorted(r_ibscbs, key=lambda x: (x['F2B_FILIAL'], x['F2B_REGRA'])):
        k = (r['F2B_FILIAL'], r['F2B_REGRA'], r['F2B_CODESC'])
        if r['F2B_STATUS'] != '2' or k in vistos or (r['F2B_VIGFIM'] and r['F2B_VIGFIM'] < hoje):
            continue
        vistos.add(k)
        e = esc.get(r['F2B_CODESC'])
        if not r['F2B_CODESC'] or not e:
            achado = 'regra sem escrituração'
        elif not e['CJ2_CSTCCT']:
            achado = 'escrituração %s sem cClassTrib' % r['F2B_CODESC']
        elif e['CJ2_CSTCCT'] not in ckb_ok:
            achado = 'cClassTrib %s não vale em %s' % (e['CJ2_CSTCCT'], data_br(virada))
        else:
            continue
        linhas.append(L(r['F2B_FILIAL'], [r['F2B_REGRA'], TRIB_NOME[r['F2B_TRIB']], r['F2B_FILIAL'], achado]))
    vs.append(V('r10', 'regras', 'crit', 'Regra sem classificação tributária válida', ['regra', 'regras'],
                ['Regra', 'Tributo', 'Filial', 'O que falta'], ['t'] * 4, linhas,
                'Regras aprovadas de IBS e CBS sem escrituração, sem cClassTrib ou com cClassTrib que não vale na '
                'tabela oficial em %s.' % data_br(virada),
                'Sem cClassTrib vigente, a regra não informa a classificação na nota: rejeição na SEFAZ e risco de '
                'autuação, segundo a TOTVS.',
                'Ligar a regra a uma escrituração com cClassTrib da tabela oficial vigente. Se a tabela estiver '
                'velha, importar a nova pela rotina da tabela cClassTrib.', 'Configurador de Tributos > Regras Tributárias',
                ok_texto='toda regra aprovada de IBS e CBS tem cClassTrib vigente em %s.' % data_br(virada)))

    sx6 = t.get('SX6')
    par = {}
    if sx6 is not None:
        for r in sx6:
            par.setdefault(r['X6_VAR'], []).append(r)
    linhas = []
    if sx6 is None:
        linhas.append(L('', ['Leitura dos parâmetros', 'não lido', 'a carga não conseguiu ler os parâmetros']))
    else:
        csts_xml = set()
        for r in par.get('MV_CSTGXML', []):
            csts_xml |= {c.strip() for c in re.split(r'[/;,]', r['X6_CONTEUD']) if c.strip()}
        for r in sorted(r_ibscbs, key=lambda x: (x['F2B_FILIAL'], x['F2B_REGRA'])):
            if r['F2B_STATUS'] != '2' or (r['F2B_VIGFIM'] and r['F2B_VIGFIM'] < hoje):
                continue
            c, cst = cct(r)
            cst = (cst or c[:3]).strip()
            if cst and cst not in csts_xml and cst not in conh.get('cst_sem_grupo', []):
                linhas.append(L(r['F2B_FILIAL'], [r['F2B_REGRA'], 'CST %s' % cst, 'fora do parâmetro dos CSTs '
                                                                                'que geram o grupo IBS/CBS no XML']))
    vs.append(V('r11', 'regras', 'crit', 'CST da regra fora do XML', ['regra', 'regras'],
                ['Regra', 'CST', 'Situação'], ['t', 't', 't'], linhas,
                'CSTs das regras aprovadas de IBS e CBS que não estão no parâmetro MV_CSTGXML.',
                'O Protheus só monta o grupo IBS/CBS da NF-e para os CSTs desse parâmetro. CST fora dele faz a nota '
                'sair sem o grupo.',
                'Incluir o CST no MV_CSTGXML (separado por "/") depois de conferir na nota técnica que o CST exige '
                'o grupo.', 'Configurador (parâmetros)',
                ok_texto='todo CST das regras aprovadas está no MV_CSTGXML (%s).'
                % ', '.join(sorted({c.strip() for r in par.get('MV_CSTGXML', [])
                                     for c in re.split(r'[/;,]', r['X6_CONTEUD']) if c.strip()})) if sx6 else ''))

    linhas = []
    if sx6 is None:
        linhas.append(L('', ['Leitura dos parâmetros', 'não lido', 'Sincronizar de novo; se persistir, avisar a TI']))
    else:
        papel = conh.get('parametros', {})
        for var in PARAM_REFORMA:
            rs = par.get(var, [])
            info = papel.get(var, {})
            if not rs:
                linhas.append(L('', [var, info.get('funcao', ''), 'não existe na base: ' + info.get('se_faltar', '')]))
            elif var == 'MV_RTC55':
                for r in rs:
                    d = r['X6_CONTEUD'].strip()
                    try:
                        dd = dt.datetime.strptime(d, '%d/%m/%Y').strftime('%Y%m%d')
                    except ValueError:
                        dd = ''
                    if not dd or dd > hoje:
                        linhas.append(L(r['X6_FIL'], [var, info.get('funcao', ''), 'conteúdo "%s" (filial %s): '
                                                      'precisa ser uma data até hoje' % (d, r['X6_FIL'] or 'todas')]))
    vs.append(V('r12', 'regras', 'crit', 'Parâmetros da reforma faltando', ['parâmetro', 'parâmetros'],
                ['Parâmetro', 'Para que serve', 'Situação'], ['t', 't', 't'], linhas,
                'Parâmetros que a TOTVS entrega nos pacotes da reforma e que a Gnatus precisa ter antes de %s.'
                % data_br(virada),
                'O MV_DESPICO desliga o PIS e a COFINS calculados pela TES em %s; os outros marcam que o pacote '
                'fiscal de dezembro foi aplicado. Parâmetro que não existe indica pacote que não chegou.' % data_br(virada),
                'A TI aplica a Expedição Contínua do Fiscal de dezembro na base TESTE, confere e leva para '
                'produção; o Fiscal confirma a data de desligamento do PIS e da COFINS.', 'Configurador (parâmetros)',
                ok_texto='os parâmetros da reforma existem e o MV_RTC55 está ativo.'))

    sx2 = t.get('SX2')
    linhas = []
    if sx2 is None:
        linhas.append(L('', ['Leitura do dicionário', '-', 'não lido', 'Sincronizar de novo']))
    elif sx2:
        modos = defaultdict(list)
        for r in sx2:
            modos[(r['X2_MODO'], r['X2_MODOUN'], r['X2_MODOEMP'])].append(r['X2_CHAVE'])
        if len(modos) > 1:
            maior = max(modos.items(), key=lambda x: len(x[1]))[0]
            nome = {'C': 'compartilhado', 'E': 'exclusivo'}
            for m, tabs in sorted(modos.items()):
                if m != maior:
                    for tb in sorted(tabs):
                        linhas.append(L('', [tb, ' / '.join(nome.get(x, x) for x in m),
                                             ' / '.join(nome.get(x, x) for x in maior), 'diferente das outras tabelas '
                                                                                         'de perfis']))
    vs.append(V('r13', 'regras', 'warn', 'Perfis com compartilhamento diferente', ['tabela', 'tabelas'],
                ['Tabela', 'Hoje (filial / unidade / empresa)', 'As outras', 'Situação'], ['t'] * 4, linhas,
                'Se as tabelas de perfis do Configurador (%s) têm o mesmo modo de compartilhamento.'
                % ', '.join(TAB_PERFIS),
                'A TOTVS orienta manter essas tabelas no mesmo modo. Modo diferente faz o perfil achar a regra '
                'errada ou não achar nenhuma.',
                'A TI iguala o modo pelo Configurador na base TESTE, testa o simulador do Configurador e só então '
                'leva para produção.', 'Configurador (dicionário)',
                ok_texto='as tabelas de perfis estão no mesmo modo de compartilhamento.'))

    # visao Cadastros: regras do Configurador e tabelas de apoio
    reforma = set(TRIB_NOME) | {'ISFED'}
    nome_trib = {r['F2E_TRIB']: r['F2E_DESC'] for r in t['F2E']}
    cobre_corte = {(r['F2B_FILIAL'], r['F2B_TRIB']) for r in r_ibscbs if vigente_em(r, corte)}
    grupos = defaultdict(list)
    for r in regras:
        k = tuple(r[c] for c in ('F2B_FILIAL', 'F2B_REGRA', 'F2B_TRIB', 'F2B_PERFOP', 'F2B_PERFPR', 'F2B_PERFPA',
                                 'F2B_PEROD', 'F2B_VIGINI', 'F2B_VIGFIM', 'F2B_STATUS', 'F2B_RALIQ', 'F2B_CODESC'))
        grupos[k].append(r)
    regs = []
    regs_pis = []
    for k, iguais in grupos.items():
        r = iguais[0]
        trib = r['F2B_TRIB']
        f = []
        if trib in TRIB_NOME and r['F2B_STATUS'] == '2' and (r['F2B_FILIAL'], trib) not in cobre_corte:
            f.append(('vence', 'sem vigência em 01/01/%d' % (ano + 1)))
        if trib in ('PIS', 'COF') and r['F2B_STATUS'] == '2' and not r['F2B_VIGFIM']:
            f.append(('pis', 'PIS ou COFINS sem fim de vigência'))
        if r['F2B_STATUS'] != '2':
            f.append(('teste', 'não aprovada'))
        if len(iguais) > 1:
            f.append(('dup', '%d linhas iguais' % len(iguais)))
        c, cst = cct(r)
        regs.append(registro(
            [r['F2B_REGRA'], r['F2B_DESC'], TRIB_NOME.get(trib) or nome_trib.get(trib) or trib,
             r['F2B_FILIAL'] or 'todas', r['F2B_VIGINI'] or None, r['F2B_VIGFIM'] or None,
             STATUS_REGRA.get(r['F2B_STATUS'], r['F2B_STATUS']),
             'operação %s, produto %s, participante %s' % (r['F2B_PERFOP'] or '-', r['F2B_PERFPR'] or '-',
                                                          r['F2B_PERFPA'] or '-'),
             ('%s / CST %s' % (c, cst or '-')) if c else None, aliq.get(r['F2B_RALIQ']), juntar(f) or 'em dia'],
            f, trib in reforma, 0, r['F2B_FILIAL']))
        if trib in ('PIS', 'COF'):
            regs_pis.append(regs[-1])
    regs.sort(key=lambda x: (-x['u'], x['c'][2], x['c'][3], x['c'][0]))

    def conta(k, nome, serve, base):
        return {'k': k, 'nome': nome, 'serve': serve, 'base': len(base),
                'falta': sum(1 for x in base if k in x['k']), 'falta_uso': None, 'pct': None}

    nbs_fora = sum(1 for v in nbs_prod.values() if v not in el0)
    syd_ibs = sum(1 for r in t['SYD'] if any(r[c] for c in ('YD_ALADCBS', 'YD_ALADIBS', 'YD_ALRBCBS', 'YD_ALRBIBS',
                                                            'YD_ALRDCBS', 'YD_ALRDIBS')))
    tribs = {r['F2E_TRIB'] for r in t['F2E']}
    tem_trib = [n for c, n in (('CBSFED', 'CBS'), ('IBSEST', 'IBS estadual'), ('IBSMUN', 'IBS municipal'),
                               ('ISFED', 'Imposto Seletivo')) if c in tribs]
    sem_trib = [n for c, n in (('CBSFED', 'CBS'), ('IBSEST', 'IBS estadual'), ('IBSMUN', 'IBS municipal'),
                               ('ISFED', 'Imposto Seletivo')) if c not in tribs]

    def qtd_falta(base, falta, chave, texto):
        return sum(1 for r in base if any(x[1].startswith(texto) for x in falta[chave(r)]))

    cad['regras'] = {
        'titulo': 'Regras fiscais', 'unidade': ['regra', 'regras'],
        'rotina': 'Configurador de Tributos > Regras Tributárias',
        'escopo': 'Regras do Configurador de Tributos de todos os tributos e filiais. Linhas iguais aparecem uma vez.',
        'rotulos': {'incompletos': 'Com ponto de atenção', 'uso': 'Só IBS, CBS e Imposto Seletivo',
                    'uso_curto': 'de IBS, CBS e Imposto Seletivo'},
        'colunas': ['Regra', 'Descrição', 'Tributo', 'Filial', 'Início', 'Fim', 'Situação', 'Perfis',
                    'Classificação e CST', 'Alíquota', 'Ponto de atenção'],
        'fmt': ['t', 't', 't', 't', 'd', 'd', 't', 't', 't', 'pct', 't'],
        'campos': [
            conta('vence', 'Sem vigência em %d' % (ano + 1), 'Regras aprovadas de CBS e IBS que não valem em '
                  '01/01/%d e não têm outra regra que valha.' % (ano + 1), [x for x in regs if x['u']]),
            conta('pis', 'PIS e COFINS sem fim', 'Regras aprovadas de PIS e COFINS sem data final; os dois '
                  'tributos acabam em %d.' % (ano + 1), regs_pis),
            conta('teste', 'Não aprovadas', 'Regras em teste não calculam nas notas.', regs),
            conta('dup', 'Com linhas repetidas', 'A mesma regra gravada mais de uma vez com os mesmos perfis e '
                  'vigência.', regs),
        ],
        'registros': regs,
        'apoio': {
            'colunas': ['Cadastro', 'No Protheus', 'O que alimenta', 'Registros', 'Situação'],
            'fmt': ['t', 't', 't', 'int', 't'],
            'linhas': [
                ['Classificação Tributária', 'Configurador de Tributos', 'Classificação e CST de cada regra de IBS e '
                 'CBS.', len(t['CKB']), 'Tem a 200030 (dispositivos médicos, redução de 60%).' if tem_200030 else
                 'Sem a 200030 (dispositivos médicos, redução de 60%).'],
                ['Tributos do Configurador', 'Configurador de Tributos', 'Quais tributos podem ter regra.',
                 len(t['F2E']), ('Cadastrados: %s.' % ', '.join(tem_trib) if tem_trib else 'Nenhum da reforma.') +
                 (' Faltam: %s.' % ', '.join(sem_trib) if sem_trib else '')],
                ['Tabela NBS', 'NBS', 'Classificação do serviço e NFS-e nacional.', len(t['EL0']),
                 '%s serviços com NBS, %s fora da tabela.' % (mil(len(nbs_prod)), mil(nbs_fora))],
                ['Municípios', 'Municípios (IBGE)', 'Município de destino do IBS municipal.', len(t['CC2']),
                 '%s clientes e %s fornecedores ativos com código fora da tabela.'
                 % (mil(qtd_falta(nac_cli, falta_c, ch_c, 'município fora')),
                    mil(qtd_falta(nac_forn, falta_f, ch_f, 'município fora')))],
                ['Tabela de NCM', 'NCM', 'NCM do produto e alíquotas da importação.', len(t['SYD']),
                 '%s produtos ativos com NCM fora da tabela. Alíquotas de IBS e CBS preenchidas em %s NCMs.'
                 % (mil(qtd_falta(ativos, falta_p, ch_p, 'NCM fora da tabela')), mil(syd_ibs))],
                ['Complemento do Cliente', 'Complemento do Cliente', 'Ente governamental da venda a órgão público.',
                 len(t['AI0']), '%s com ente governamental; %s clientes com nome de órgão público sem ele.'
                 % (mil(sum(1 for v in ente.values() if v)), mil(sum(1 for k in orgao if not ente.get(k))))],
                ['Exceções fiscais', 'Exceções Fiscais', 'ICMS e IPI por grupo tributário. Não muda o IBS e a CBS.',
                 len(t['SF7']), '%s produtos ativos sem grupo tributário.'
                 % mil(sum(1 for r in ativos if not r['B1_GRTRIB']))],
            ]}}
    for a in ('prod', 'forn', 'cli'):
        cad[a]['registros'].sort(key=lambda x: (-x['u'], -x['n'], x['c'][0], x['c'][1]))

    # ================= CREDITOS E IMPOSTOS =================
    linhas = [L(fil, ['%s/%s' % (fil, doc), cod_loja(e['cli']['A1_COD'], e['cli']['A1_LOJA']), e['uf'],
                      TIPO_CLI.get(e['cli']['A1_TIPO'], e['cli']['A1_TIPO']), e['difal']], n=e['difal'])
              for (fil, doc, serie), e in k1_nf.items()]
    linhas.sort(key=lambda x: -x['n'])
    partes = ['R$\u00a0%s em %s' % ('{:,.0f}'.format(v).replace(',', '.'), k.lower()) for k, v in
              sorted(por_fin.items(), key=lambda x: -x[1])]
    vs.append(V('k1', 'cred', 'warn', 'DIFAL pago em venda para contribuinte', ['nota', 'notas'],
                ['Nota', 'Cliente', 'UF', 'Finalidade', 'DIFAL'], ['t', 't', 't', 't', 'rs'], linhas,
                'Notas de %d com DIFAL para cliente contribuinte com inscrição estadual%s.'
                % (ano, (': ' + '; '.join(partes)) if partes else ''),
                'Na venda para contribuinte, o DIFAL da EC 87 não é da Gnatus: na revenda não há DIFAL e, no uso e '
                'consumo, quem recolhe é o cliente, salvo quando a UF de destino passa isso ao remetente. Pago sem ser '
                'devido, é valor a pedir de volta à UF.',
                '1) Conferir o cadastro do cliente na aba Clientes. 2) O Fiscal confirma, UF por UF, se havia '
                'responsabilidade do remetente. 3) Se for indevido, corrigir TES e cadastro e juntar as guias pagas '
                'no pedido de restituição.', 'Consulta de Notas de Saída', sufixo=' de %d' % ano, valor=True,
                extras=[{'tipo': 'distinto', 'col': 1, 'rotulo': 'clientes'}],
                ok_texto='nenhuma nota do ano recolheu DIFAL para cliente contribuinte.'))

    k2_nf = {}
    for r in t['SD2']:
        if r['D2_DIFAL'] != 0 or r['D2_VALICM'] <= 0 or not r['D2_CF'].startswith('6'):
            continue
        c = cli.get((r['D2_FILIAL'], r['D2_CLIENTE'], r['D2_LOJA']))
        if not c or c['A1_EST'] == 'EX' or not (c['A1_CONTRIB'] == '2' or ie_vazia(c['A1_INSCR'])):
            continue
        k = (r['D2_FILIAL'], r['D2_DOC'], r['D2_SERIE'])
        e = k2_nf.setdefault(k, {'cli': c, 'uf': r['D2_EST'] or c['A1_EST'], 'v': 0.0})
        e['v'] += r['D2_TOTAL']
    linhas = [L(fil, ['%s/%s' % (fil, doc), cod_loja(e['cli']['A1_COD'], e['cli']['A1_LOJA']), e['uf'],
                      'Não contribuinte' if e['cli']['A1_CONTRIB'] == '2' else 'Sem IE', e['v']], n=e['v'])
              for (fil, doc, serie), e in k2_nf.items()]
    linhas.sort(key=lambda x: -x['n'])
    vs.append(V('k2', 'cred', 'warn', 'Venda a não contribuinte de outra UF sem DIFAL', ['nota', 'notas'],
                ['Nota', 'Cliente', 'UF', 'Cadastro', 'Mercadoria'], ['t', 't', 't', 't', 'rs'], linhas,
                'Notas para fora de SP, com ICMS, para cliente não contribuinte e sem DIFAL. O valor é o da mercadoria, '
                'não do imposto.', 'Se o DIFAL era devido, a UF de destino pode cobrar com multa e juros.',
                'O Fiscal confere a TES dessas notas (Calcula DIFAL) e o cadastro do cliente.',
                'Consulta de Notas de Saída', sufixo=' de %d' % ano, valor=True, valor_prefixo='mercadoria',
                ok_texto='toda venda interestadual a não contribuinte com ICMS calculou DIFAL.'))

    k3 = {}
    k4 = {}
    for r in t['SD1']:
        p = prod.get(r['D1_COD'])
        if not p or p['B1_TIPO'] not in INSUMO:
            continue
        f4 = tes.get((r['D1_FILIAL'], r['D1_TES']))
        if not f4:
            continue
        icm = r['D1_VALICM'] if f4['F4_CREDICM'] == 'N' and r['D1_VALICM'] > 0 else 0.0
        ipi = r['D1_VALIPI'] if f4['F4_CREDIPI'] == 'N' and r['D1_VALIPI'] > 0 else 0.0
        k = (r['D1_FILIAL'], r['D1_TES'])
        if icm or ipi:
            g = k3.setdefault(k, {'f4': f4, 'q': 0, 'icm': 0.0, 'ipi': 0.0})
            g['q'] += 1
            g['icm'] += icm
            g['ipi'] += ipi
        if f4['F4_PISCRED'] != '1':
            g = k4.setdefault(k, {'f4': f4, 'q': 0, 'base': 0.0})
            g['q'] += 1
            g['base'] += r['D1_TOTAL']
    linhas = [L(fil, ['%s %s' % (cod, g['f4']['F4_TEXTO']), fil, g['q'], g['icm'] or None, g['ipi'] or None],
                q=g['q'], n=g['icm'] + g['ipi']) for (fil, cod), g in k3.items()]
    linhas.sort(key=lambda x: -x['n'])
    vs.append(V('k3', 'cred', 'warn', 'ICMS e IPI de insumo sem crédito', ['item de compra', 'itens de compra'],
                ['TES', 'Filial', 'Itens', 'ICMS sem crédito', 'IPI sem crédito'], ['t', 't', 'int', 'rs', 'rs'],
                linhas,
                'Compras de matéria-prima, embalagem e intermediário em que a TES não credita o ICMS ou o IPI '
                'destacados.',
                'Insumo da industrialização dá crédito de ICMS e IPI. TES sem crédito em compra de insumo é imposto '
                'pago a mais.',
                'O Fiscal confere as TES abaixo. Se o crédito era devido, corrigir a TES e levantar o crédito '
                'extemporâneo.', 'Cadastro de TES', sufixo=' em %d' % ano, valor=True,
                ok_texto='toda compra de insumo com ICMS ou IPI destacado credita o imposto.'))
    linhas = [L(fil, ['%s %s' % (cod, g['f4']['F4_TEXTO']), fil, g['q'],
                      PISCRED.get(g['f4']['F4_PISCRED'], g['f4']['F4_PISCRED'] or 'em branco'), g['base']],
                q=g['q'], n=g['base']) for (fil, cod), g in k4.items()]
    linhas.sort(key=lambda x: -x['n'])
    vs.append(V('k4', 'cred', 'warn', 'Insumo sem crédito de PIS e COFINS', ['item de compra', 'itens de compra'],
                ['TES', 'Filial', 'Itens', 'Crédito de PIS e COFINS', 'Base sem crédito'],
                ['t', 't', 'int', 't', 'rs'], linhas,
                'Compras de insumo em que a TES não está em Credita PIS e COFINS.',
                'No regime não cumulativo, insumo dá crédito de 9,25% de PIS e COFINS. Se o regime e a natureza do '
                'item se confirmarem, a base ao lado é crédito não aproveitado.',
                'O Fiscal confirma o regime e se o item e insumo; depois, corrigir a TES e levantar o crédito '
                'extemporâneo.', 'Cadastro de TES', sufixo=' em %d' % ano, valor=True, valor_prefixo='base',
                ok_texto='toda compra de insumo credita PIS e COFINS.'))

    cod_cbs = t['_COD_CBS']
    cod_ibs = t['_COD_IBS']
    z_ibs = {r['F2D_IDREL'] for r in t['F2D_ZERO'] if r['F2D_TRIB'] in cod_ibs}
    z_cbs = {r['F2D_IDREL'] for r in t['F2D_ZERO'] if r['F2D_TRIB'] in cod_cbs}
    fil_rel = {r['F2D_IDREL']: r['F2D_FILIAL'] for r in t['F2D_ZERO']}
    sd2_rel = {r['D2_IDTRIB']: r for r in t['SD2'] if r['D2_IDTRIB']}
    linhas = []
    for rel in sorted(z_ibs - z_cbs):
        r = sd2_rel.get(rel)
        if r:
            linhas.append(L(r['D2_FILIAL'], ['%s/%s' % (r['D2_FILIAL'], r['D2_DOC']), '%s %s' % (r['D2_ITEM'],
                                                                                              codigo_tela(r['D2_COD'])),
                                             r['D2_CF'], r['D2_TES'], r['D2_TOTAL']]))
        else:
            linhas.append(L(fil_rel.get(rel, ''), ['anterior a %s' % data_br(desde), rel[:13], '-', '-', None]))
    linhas.sort(key=lambda x: x['c'][0])
    vs.append(V('k5', 'cred', 'crit', 'IBS zerado com CBS calculada', ['item de nota de saída', 'itens de nota de saída'],
                ['Nota', 'Item e produto', 'CFOP', 'TES', 'Valor do item'], ['t', 't', 't', 't', 'rs'], linhas,
                'Itens em que o Configurador calculou a CBS e deixou o IBS estadual em zero.',
                'Em %d o IBS estadual não pode sair zerado: foi isso que fez a SEFAZ rejeitar a NF 091460 em '
                'setembro.' % ano,
                'A TI cruza as notas com a regra escolhida para achar o padrão; o Fiscal decide o que fazer com as '
                'notas já autorizadas.', 'Configurador de Tributos > Regras Tributárias',
                ok_texto='todo item com CBS calculada também tem IBS estadual.'))

    soma = defaultdict(float)
    for r in t['F2D_APUR']:
        soma[(r['F2D_TABELA'], r['F2D_TRIB'])] += r['F2D_VALOR']
    linhas = []
    for nome, cods in (('CBS', cod_cbs), ('IBS estadual', cod_ibs), ('IBS municipal', t['_COD_MUN'])):
        deb = sum(soma[('SD2', c)] for c in cods)
        cred = sum(soma[('SD1', c)] for c in cods)
        linhas.append(L('', [nome, deb, cred, 'teste', deb - cred], q=0))
    vs.append(V('k6', 'cred', 'info', 'Apuração-teste de IBS e CBS', ['', ''],
                ['Tributo', 'Débito nas saídas', 'Crédito nas entradas', 'Situação', 'Saldo'],
                ['t', 'rs', 'rs', 't', 'rs'], linhas,
                'Quanto o Protheus calculou de IBS e CBS nas saídas e nas entradas desde o início das regras.',
                'Em %d os valores são de teste. Servem para provar que débito e crédito estão saindo antes de %d.'
                % (ano, ano + 1), 'Nada a recolher; acompanhar mes a mes.', 'Configurador de Tributos > Apuração',
                fixo=True, resumo_fixo='Valores calculados nas notas desde o início das regras'))

    sem_forn = {c['final']: c for c in conh['cfop_sem_fornecimento']}
    ext = conh['exterior']
    aliq_prox = conh['aliquotas'].get(str(ano + 1), {}).get('cbs')

    def classe_cfop(cf):
        if not cf or len(cf) != 4:
            return None
        if cf[0] == '7':
            return ext.get('excecoes', {}).get(cf[1:]) or ext
        if cf[0] in '56':
            return sem_forn.get(cf[1:])
        return None

    cbs_item = {(r['F2D_FILIAL'], r['F2D_IDREL']): r for r in t['F2D_CBS']}
    grp = defaultdict(lambda: {'nfs': set(), 'base': 0.0, 'cbs': 0.0})
    for r in t['SD2']:
        c = classe_cfop(r['D2_CF']) if r['D2_IDTRIB'] else None
        f = cbs_item.get((r['D2_FILIAL'], r['D2_IDTRIB'])) if c else None
        if f:
            g = grp[(r['D2_FILIAL'], r['D2_CF'])]
            g['nfs'].add(r['D2_DOC'] + r['D2_SERIE'])
            g['base'] += f['F2D_BASE']
            g['cbs'] += f['F2D_VALOR']
    linhas = []
    for (fil, cf), g in grp.items():
        c = classe_cfop(cf)
        proj = g['base'] * aliq_prox / 100 if aliq_prox else None
        if c['cclasstrib'] in ('', '-'):
            indicada = 'A definir'
        elif c.get('confirmado'):
            indicada = c['cclasstrib']
        else:
            indicada = '%s (confirmar)' % c['cclasstrib']
        linhas.append(L(fil, [cf, c['operacao'], indicada, fil, len(g['nfs']), g['base'], proj],
                        q=len(g['nfs']), n=proj if proj is not None else g['cbs']))
    linhas.sort(key=lambda x: -x['n'])
    vs.append(V('k7', 'cred', 'crit', 'CBS calculada em remessa, retorno e exportação', ['nota', 'notas'],
                ['CFOP', 'Operação', 'Classificação indicada', 'Filial', 'Notas no ano', 'Base no ano',
                 'CBS em %d a %s%%' % (ano + 1, str(aliq_prox).replace('.', ',')) if aliq_prox else 'CBS de teste'],
                ['t', 't', 't', 't', 'int', 'rs0', 'rs0'], linhas,
                'Saídas do ano em que o Configurador calculou CBS numa operação que não é venda: remessa e retorno '
                '(conserto, depósito, comodato, exposição, conta e ordem), transferência entre filiais e '
                'exportação. A classificação indicada vem da tabela oficial de cClassTrib.',
                'Com uma classificação só (tributação integral), essas operações vão pagar CBS em %d. A última '
                'coluna mostra quanto seria com a alíquota de %d (%s%%), se as regras novas copiarem as de hoje. '
                'Na transferência para o depósito a outra filial toma o crédito, mas o débito é recolhido antes e a '
                'nota sai com a classificação errada.'
                % (ano + 1, ano + 1, str(aliq_prox).replace('.', ',') if aliq_prox else '-'),
                'O Fiscal confirma a classificação de cada CFOP; a TI cria regras com escrituração própria '
                '(perfil de operação com esses CFOPs) antes de aprovar as regras de %d.' % (ano + 1),
                'Configurador de Tributos > Regras Tributárias', sufixo=' em %d' % ano, valor=True,
                valor_prefixo='CBS em %d' % (ano + 1) if aliq_prox else '',
                link=['regras', 'r3', 'Ver a classificação das regras'],
                ok_texto='nenhuma remessa, retorno ou exportação com CBS calculada.'))

    sem_id = defaultdict(lambda: {'q': 0, 'v': 0.0, 'nfs': set()})
    for r in t['SD1']:
        if r['D1_TES'] and not r['D1_IDTRIB']:
            g = sem_id[(r['D1_FILIAL'], r['D1_CF'], r['D1_TES'])]
            g['q'] += 1
            g['v'] += r['D1_TOTAL']
            g['nfs'].add(r['D1_DOC'] + r['D1_SERIE'] + r['D1_FORNECE'])
    linhas = []
    for (fil, cf, cod), g in sem_id.items():
        f4 = tes.get((fil, cod)) or {}
        linhas.append(L(fil, [cf, '%s %s' % (cod, f4.get('F4_TEXTO', '')), fil, len(g['nfs']), g['v']],
                        q=g['q'], n=g['v']))
    linhas.sort(key=lambda x: -x['n'])
    vs.append(V('k8', 'cred', 'warn', 'Entrada que não passa pelo Configurador', ['item de compra', 'itens de compra'],
                ['CFOP', 'TES', 'Filial', 'Notas no ano', 'Valor dos itens'], ['t', 't', 't', 'int', 'rs'], linhas,
                'Itens de notas de entrada do ano sem cálculo do Configurador de Tributos (sem identificador de '
                'tributos no item).',
                'Em %d o crédito de CBS e IBS sai do cálculo do Configurador na entrada. Item que não passa por '
                'ele não gera crédito, mesmo quando a nota do fornecedor destaca o imposto: frete, energia, '
                'telefonia e serviço tomado são os casos mais comuns.' % (ano + 1),
                'A TI descobre por qual rotina essas notas entram (conhecimento de frete, nota de serviço, '
                'importação de XML) e se ela chama o Configurador; o Fiscal confirma quais dão crédito.',
                'Documento de Entrada', sufixo=' em %d' % ano, valor=True,
                ok_texto='toda entrada do ano passou pelo Configurador de Tributos.'))

    linhas = []
    for k, g in cred_icms_forn.items():
        a2 = forn_idx.get(k) or {}
        linhas.append(L(k[0], [cod_loja(*k[1:]), a2.get('A2_NOME', ''),
                              DEDBSPC.get(a2.get('A2_DEDBSPC'), a2.get('A2_DEDBSPC') or 'vazia'), k[0],
                              len(g['nfs']), g['icms'], g['mais']], q=g['itens'], n=g['mais']))
    linhas.sort(key=lambda x: -x['n'])
    vs.append(V('k9', 'cred', 'crit', 'Crédito de PIS/COFINS com o ICMS na base', ['item de compra', 'itens de compra'],
                ['Fornecedor', 'Nome', 'Dedução no cadastro', 'Filial', 'Notas no ano', 'ICMS na base',
                 'Crédito a maior'], ['t', 't', 't', 't', 'int', 'rs', 'rs'], linhas,
                'Itens de compra do ano, de fornecedor do Brasil, em que a base do crédito de PIS e COFINS ficou maior '
                'que o valor da mercadoria com frete, seguro, despesas e IPI, menos o ICMS destacado: o ICMS entrou na '
                'base do crédito. Quem decide isso é o campo "Ded. Base PIS/COFINS" do fornecedor: com "Nenhum" o '
                'Protheus não tira o ICMS; com "Legado" tira.',
                'Desde 01/05/2023 o ICMS da compra não dá crédito de PIS e COFINS (Lei 14.592/2023, art. 6º e 7º). '
                'Crédito a maior é autuação com multa e juros, e a EFD-Contribuições sai errada. A última coluna '
                'estima o excesso: ICMS na base vezes as alíquotas de PIS e COFINS do item. Compras do exterior '
                'ficam de fora, porque a base da importação é outra. Na medição de 17/12 havia excesso também em '
                '2023, 2024 e 2025.',
                'O Fiscal confirma se há decisão judicial que autorize o crédito; se não há, trocar a dedução desses '
                'fornecedores para "Legado" ou "ICMS" e retificar a EFD-Contribuições '
                'desde 05/2023.', 'Cadastro de Fornecedores', sufixo=' em %d' % ano, valor=True,
                valor_prefixo='crédito a maior', cadastro=True, link=['cad', 'forn', 'Abrir em Cadastros'],
                ok_texto='nenhuma compra do ano com o ICMS na base do crédito de PIS/COFINS.'))

    # k10: PIS/COFINS destacado em venda para a Zona Franca / Area de Livre Comercio. Lei 10.996/2004 art. 2:
    # aliquota zero para pessoa juridica da area que usa diretamente ou revende, com ou sem Suframa (parecer de
    # 30/12/2026, conhecimento/reforma-regras.md 8.4). Ficam de fora produto importado (origem 1, 2, 6, 7), servico,
    # garantia estendida (CFOP x933) e item sem PIS/COFINS. Na SD2 da Gnatus PIS = D2_VALIMP6 e COFINS = D2_VALIMP5.
    # A excecao das ALC (atacadista/varejista nao cumulativo) o Fiscal confere na lista.
    ZFM_MUN = {('AM', '02603'), ('AM', '01902'), ('AM', '03569'), ('AM', '03536')}
    zf_cli = {}
    for r in t['SD2']:
        pc = r['D2_VALIMP5'] + r['D2_VALIMP6']
        if pc <= 0 or r['D2_CF'][-3:] == '933':
            continue
        kc = (r['D2_FILIAL'], r['D2_CLIENTE'], r['D2_LOJA'])
        c = cli.get(kc)
        if not c or c['A1_PESSOA'] != 'J' or (c['A1_EST'], c['A1_COD_MUN']) not in ZONA_FRANCA:
            continue
        f4 = tes.get((r['D2_FILIAL'], r['D2_TES'])) or {}
        if f4.get('F4_CSTPIS') != '01' or (prod.get(r['D2_COD']) or {}).get('B1_TIPO') == 'SV':
            continue
        g = zf_cli.setdefault(kc, {'cli': c, 'base': 0.0, 'pc': 0.0, 'nfs': set(), 'imp': 0.0})
        if (r['D2_CLASFIS'] or '')[:1] in ('1', '2', '6', '7'):
            g['imp'] += pc
            continue
        g['base'] += r['D2_TOTAL']
        g['pc'] += pc
        g['nfs'].add(r['D2_DOC'] + r['D2_SERIE'])
    linhas = []
    zf_imp = 0.0
    for (fil, cod, loja), g in zf_cli.items():
        zf_imp += g['imp']
        if g['pc'] <= 0:
            continue
        c = g['cli']
        linhas.append(L(fil, [cod_loja(cod, loja), c['A1_NOME'],
                              '%s/%s' % (ZONA_FRANCA[(c['A1_EST'], c['A1_COD_MUN'])], c['A1_EST']),
                              'Zona Franca' if (c['A1_EST'], c['A1_COD_MUN']) in ZFM_MUN else 'Área de Livre Comércio',
                              TIPO_CLI.get(c['A1_TIPO'], c['A1_TIPO'] or 'vazio'), 'sim' if c['A1_SUFRAMA'] else 'não',
                              len(g['nfs']), g['base'], g['pc']], n=g['pc'], x=0 if c['A1_SUFRAMA'] else 1))
    linhas.sort(key=lambda x: -x['n'])
    vs.append(V('k10', 'cred', 'warn', 'PIS/COFINS destacado em venda para a Zona Franca (confirmar)',
                ['cliente', 'clientes'],
                ['Cliente', 'Nome', 'Município', 'Área', 'Tipo', 'Suframa', 'Notas no ano', 'Base',
                 'PIS e COFINS'], ['t', 't', 't', 't', 't', 't', 'int', 'rs', 'rs'], linhas,
                'Vendas do ano a pessoa jurídica de Manaus, Itacoatiara, Rio Preto da Eva, Presidente Figueiredo ou de '
                'uma Área de Livre Comércio em que a nota saiu com PIS e COFINS (CST 01), somadas por cliente. Ficam de '
                'fora produto importado (%s de PIS/COFINS no ano), serviço e garantia estendida. A venda a revenda '
                'com Suframa já sai sem os dois pela TES da Zona Franca.' % fmt_rs(zf_imp),
                'A Lei 10.996/2004 (art. 2º) dá alíquota zero de PIS e COFINS à venda de mercadoria para pessoa jurídica '
                'da Zona Franca que a usa diretamente ou revende, com ou sem inscrição Suframa. Nas Áreas de Livre '
                'Comércio a regra não vale para atacadista e varejista do lucro real. A Gnatus destaca os dois quando '
                'o cliente não tem Suframa: em tese, 9,25%% pagos sem ser devidos. Antes de recuperar, o Fiscal '
                'precisa fechar: prova da entrada na área sem PIN-e, texto da lei na nota, a devolução ao cliente '
                '(art. 166 do CTN) e se a lei alcança a clínica, que nenhuma Solução de Consulta tratou. Risco de '
                'aplicar errado: os 9,25%% mais multa de 75%%.' % (),
                'O Fiscal confirma o entendimento, de preferência com consulta formal à Receita, e decide sobre '
                'retificar a EFD-Contribuições e pedir a restituição. Para as próximas vendas: TES com CST 06 de '
                'PIS/COFINS e o texto da Lei 10.996 na nota para o cliente da Zona Franca, com ou sem Suframa.',
                'Cadastro de TES', sufixo=' em %d' % ano, valor=True, valor_prefixo='PIS/COFINS',
                extras=[{'tipo': 'x', 'rotulo': 'sem Suframa'}], link=['cli', 'c10', 'Ver as clínicas sem Suframa'],
                ok_texto='nenhuma venda do ano para a Zona Franca saiu com PIS e COFINS.'))

    # ================= FINANCEIRO =================
    se1_nf = set()
    se1_nf_val = defaultdict(float)
    se1_nf_tem = set()
    se1_ped = defaultdict(float)
    se1_ped_tem = set()
    for r in t.get('SE1_CONF', []):
        se1_nf.add((r['E1_FILIAL'], r['E1_PREFIXO'], r['E1_NUM'], r['E1_CLIENTE']))
        if r['E1_PREFIXO'] == 'PED':
            se1_ped_tem.add((r['E1_FILIAL'], r['E1_NUM']))
    for r in t['SE1']:
        k = (r['E1_FILIAL'], r['E1_PREFIXO'], r['E1_NUM'], r['E1_CLIENTE'])
        se1_nf.add(k)
        if r['E1_TIPO'] == 'NF':
            se1_nf_val[k] += r['E1_VALOR']
            se1_nf_tem.add(k)
        if r['E1_PREFIXO'] == 'PED':
            se1_ped[(r['E1_FILIAL'], r['E1_NUM'])] += r['E1_VALOR']
            se1_ped_tem.add((r['E1_FILIAL'], r['E1_NUM']))
    pedido = {}
    for r in t['SD2']:
        pedido.setdefault((r['D2_FILIAL'], r['D2_DOC'], r['D2_SERIE']), r['D2_PEDIDO'])
    x1 = []
    x2 = []
    for r in t['SF2']:
        if not r['F2_DUPL']:
            continue
        fil = r['F2_FILIAL']
        k = (fil, r['F2_PREFIXO'], r['F2_DUPL'], r['F2_CLIENTE'])
        ped = pedido.get((fil, r['F2_DOC'], r['F2_SERIE']), '')
        if k not in se1_nf and (fil, ped) not in se1_ped_tem:
            x1.append(L(fil, ['%s/%s' % (fil, r['F2_DOC']), r['F2_EMISSAO'], cod_loja(r['F2_CLIENTE'], r['F2_LOJA']),
                              ped or '-', r['F2_VALFAT']], n=r['F2_VALFAT']))
        if k in se1_nf_tem:
            dif = r['F2_VALFAT'] - se1_nf_val[k]
            if abs(dif) > 1:
                pv = se1_ped.get((fil, ped), 0.0)
                x2.append(L(fil, ['%s/%s' % (fil, r['F2_DOC']), r['F2_VALFAT'], se1_nf_val[k], pv or None, dif],
                            n=abs(dif), x=1 if pv and abs(dif - pv) <= 1 else 0))
    x1.sort(key=lambda x: -x['n'])
    x2.sort(key=lambda x: -x['n'])
    vs.append(V('x1', 'fin', 'crit', 'Nota de saída sem título a receber', ['nota', 'notas'],
                ['Nota', 'Emissão', 'Cliente', 'Pedido', 'Valor faturado'], ['t', 'd', 't', 't', 'rs'], x1,
                'Notas com duplicata que não têm título a receber, nem da nota nem do pedido (Gera Tít. Ped.).',
                'Venda sem título não é cobrada e não entra no fluxo de caixa.',
                'O Financeiro confere cada nota com o pedido e gera o título que falta.', 'Contas a Receber',
                sufixo=' de %d' % ano, valor=True,
                ok_texto='toda nota de saída do ano com duplicata tem título a receber.'))
    vs.append(V('x2', 'fin', 'warn', 'Título diferente do valor da nota', ['nota', 'notas'],
                ['Nota', 'Valor faturado', 'Títulos da nota', 'Títulos PED do pedido', 'Diferença'],
                ['t', 'rs', 'rs', 'rs', 'rs'], x2,
                'Notas em que a soma dos títulos da nota não bate com o valor faturado, com diferença acima de R$ 1.',
                'Pode ser parcela que falta ou parte cobrada por título do pedido. Nos dois casos, o Contas a Receber '
                'não mostra o que o cliente deve.',
                'O Financeiro abre a nota e o pedido. Quando os títulos PED cobrem a diferença, a cobrança está no '
                'pedido.', 'Contas a Receber', sufixo=' de %d' % ano, valor=True,
                extras=[{'tipo': 'x', 'rotulo': 'explicadas por título PED'}],
                ok_texto='os títulos de toda nota do ano somam o valor faturado.'))

    se2_icm = {(r['E2_FILIAL'], r['E2_NUM']) for r in t['SE2'] if r['E2_PREFIXO'] == 'ICM' and r['E2_ORIGEM'] == 'MATA460A'}
    linhas = [L(r['F6_FILIAL'], [r['F6_NUMERO'], r['F6_EST'], r['F6_DTARREC'], r['F6_DOC'] or '-', r['F6_VALOR']],
                n=r['F6_VALOR']) for r in t['SF6'] if (r['F6_FILIAL'], r['F6_NUMERO'][3:12].strip()) not in se2_icm]
    linhas.sort(key=lambda x: -x['n'])
    vs.append(V('x3', 'fin', 'warn', 'Guia de DIFAL sem título a pagar', ['guia', 'guias'],
                ['Guia', 'UF', 'Data', 'Nota', 'Valor'], ['t', 't', 'd', 't', 'rs'], linhas,
                'Guias de DIFAL e FECP emitidas no faturamento sem o título correspondente no Contas a Pagar.',
                'Guia sem título não aparece para quem paga e pode vencer sem pagamento.',
                'Abrir o painel DIFAL a Pagar e gerar os títulos das guias marcadas Sem título.',
                'Painel DIFAL a Pagar', sufixo=' de %d' % ano, valor=True,
                ok_texto='toda guia de DIFAL do ano tem título a pagar.'))

    def pago(r):
        return r['E2_SALDO'] == 0 and r['E2_BAIXA'] != ''

    grp = defaultdict(list)
    for r in t['SE2']:
        if r['E2_TIPO'] == 'NF' and r['E2_EMISSAO'] >= desde:
            grp[(r['E2_FILIAL'], r['E2_FORNECE'], r['E2_LOJA'], r['E2_NUM'], r['E2_PARCELA'], round(r['E2_VALOR'], 2))].append(r)
    linhas = []
    for k, rs in sorted(grp.items()):
        pagos = [r for r in rs if pago(r)]
        if len(rs) > 1 and len(pagos) > 1:
            for i, r in enumerate(rs):
                linhas.append(L(k[0], [cod_loja(k[1], k[2]), '%s/%s%s' % (r['E2_PREFIXO'] or 'sem prefixo', r['E2_NUM'],
                                                                         ('-' + r['E2_PARCELA']) if r['E2_PARCELA'] else ''),
                                       r['E2_ORIGEM'] or '-', r['E2_BAIXA'], r['E2_VALOR']],
                                q=1 if i == 0 else 0, n=k[5] * (len(pagos) - 1) if i == 0 else 0))
    vs.append(V('x4', 'fin', 'warn', 'Título de fornecedor pago duas vezes', ['caso', 'casos'],
                ['Fornecedor', 'Título', 'Origem', 'Baixa', 'Valor'], ['t', 't', 't', 'd', 'rs'], linhas,
                'Mesmo fornecedor, número, parcela e valor em mais de um título, todos baixados.',
                'Pode ser pagamento em dobro, ou duas notas diferentes com o mesmo número em séries diferentes.',
                'O Contas a Pagar confere as notas de entrada; se forem a mesma, pedir o estorno ao fornecedor.',
                'Contas a Pagar', sufixo=' em %d' % ano, valor=True,
                ok_texto='nenhum título de fornecedor do ano aparece pago duas vezes.'))

    grp = defaultdict(list)
    for r in t['SE2']:
        if r['E2_TIPO'] == 'TX' and r['E2_EMISSAO'] >= desde:
            grp[(r['E2_FILIAL'], r['E2_FORNECE'], r['E2_LOJA'], round(r['E2_VALOR'], 2), r['E2_VENCREA'])].append(r)
    linhas = [L(k[0], [cod_loja(k[1], k[2]), k[4], len(rs), sum(1 for r in rs if pago(r)), k[3]])
              for k, rs in sorted(grp.items()) if len(rs) > 1]
    vs.append(V('x5', 'fin', 'cal', 'Guias de imposto com mesmo valor e vencimento', ['grupo', 'grupos'],
                ['Credor', 'Vencimento', 'Títulos', 'Pagos', 'Valor de cada'], ['t', 'd', 'int', 'int', 'rs'], linhas,
                'Títulos de imposto com o mesmo credor, valor e vencimento.',
                'Hoje a verificação ainda junta guias de notas diferentes que deram o mesmo valor, então não prova '
                'duplicidade.',
                'A TI vai comparar a nota de origem de cada guia antes de apontar duplicidade. Até la, a verificação '
                'fica fora da contagem.', 'Contas a Pagar', fixo=True, sufixo=' de títulos'))

    se2_nf = {(r['E2_FILIAL'], r['E2_PREFIXO'], r['E2_NUM'], r['E2_FORNECE'], r['E2_LOJA'])
              for r in t['SE2'] + t.get('SE2_CONF', [])}
    linhas = [L(r['F1_FILIAL'], ['%s/%s' % (r['F1_FILIAL'], r['F1_DOC']), r['F1_DTDIGIT'],
                                 cod_loja(r['F1_FORNECE'], r['F1_LOJA']), r['F1_DUPL'], r['F1_VALBRUT']],
                n=r['F1_VALBRUT'])
              for r in t['SF1'] if r['F1_DUPL'] and
              (r['F1_FILIAL'], r['F1_PREFIXO'], r['F1_DUPL'], r['F1_FORNECE'], r['F1_LOJA']) not in se2_nf]
    vs.append(V('x6', 'fin', 'warn', 'Nota de entrada com duplicata sem título', ['nota', 'notas'],
                ['Nota', 'Entrada', 'Fornecedor', 'Duplicata', 'Valor'], ['t', 'd', 't', 't', 'rs'], linhas,
                'Se toda nota de entrada com duplicata gerou título a pagar.',
                'Compra sem título não é paga no vencimento.', 'Gerar o título pelo Documento de Entrada ou pelo '
                'Contas a Pagar.', 'Contas a Pagar', sufixo=' de %d' % ano, valor=True,
                ok_texto='toda nota de entrada do ano com duplicata tem título a pagar.'))

    lido = t.get('CT1_TRIB') is not None and t.get('CT5_TRIB') is not None
    linhas = []
    if lido:
        contas = [r for r in t['CT1_TRIB'] if r['CT1_CLASSE'] == '2' and r['CT1_BLOQ'] != '1']
        for trib in ('CBS', 'IBS'):
            for lado, chave in (('a recuperar (crédito das compras)', 'RECUP'),
                                ('a recolher (débito das vendas)', 'RECOLH')):
                if not any(trib in r['CT1_DESC01'].upper() and chave in r['CT1_DESC01'].upper() for r in contas):
                    linhas.append(L('', ['%s %s' % (trib, lado), 'nenhuma conta analítica com %s e "%s" na descrição'
                                         % (trib, chave.lower()), 'Plano de Contas']))
        if not t['CT5_TRIB']:
            linhas.append(L('', ['Lançamento padrão de IBS e CBS', 'nenhum lançamento padrão cita IBS ou CBS',
                                 'Lançamentos Padrão']))
    else:
        linhas.append(L('', ['Leitura do plano de contas', 'a carga não conseguiu ler o plano de contas ou os '
                             'lançamentos padrão', 'Sincronizar de novo; se persistir, avisar a TI']))
    vs.append(V('x7', 'fin', 'warn' if lido else 'info', 'Contabilidade sem IBS e CBS', ['item', 'itens'],
                ['O que falta', 'Situação hoje', 'Onde cadastrar'], ['t', 't', 't'], linhas,
                'Se o plano de contas tem conta de CBS e de IBS a recuperar e a recolher, e se algum lançamento '
                'padrão contabiliza esses tributos.',
                'A partir de %d a CBS é cobrada de verdade. Sem conta e sem lançamento padrão, o crédito das '
                'compras e o débito das vendas não aparecem no balanço, e a conciliação com a apuração fica '
                'manual.' % (ano + 1),
                'A Contabilidade define as contas; a TI cria os lançamentos padrão na base TESTE e confere com '
                'uma nota de entrada e uma de saída antes de levar para produção.',
                'Contabilidade Gerencial',
                ok_texto='há conta de CBS e de IBS a recuperar e a recolher e lançamento padrão para os dois.'))
    return vs, aviso, cad


# --------------------------------------------------------------------------------------------
# Status, trava e gravacao
# --------------------------------------------------------------------------------------------
def gravar_json(caminho, obj):
    tmp = caminho + '.tmp'
    with open(tmp, 'w', encoding='utf-8') as fh:
        json.dump(obj, fh, ensure_ascii=False, separators=(',', ':'))
    os.replace(tmp, caminho)


class Status:
    def __init__(self, fonte, total):
        self.d = {'rodando': True, 'fonte': fonte, 'inicio': dt.datetime.now().isoformat(timespec='seconds'),
                  'etapa': 'Conectando', 'tabela': '', 'passo': 0, 'passos': total, 'linhas': 0, 'ok': None,
                  'erro': '', 'pid': os.getpid()}
        self._ult = 0
        self.salvar(forcar=True)

    def salvar(self, forcar=False):
        agora = time.time()
        if forcar or agora - self._ult > 1:
            self._ult = agora
            gravar_json(ARQ_STATUS, self.d)

    def etapa(self, texto, tabela='', passo=None):
        self.d['etapa'] = texto
        self.d['tabela'] = tabela
        self.d['linhas'] = 0
        if passo is not None:
            self.d['passo'] = passo
        self.salvar(forcar=True)

    def linhas(self, n):
        self.d['linhas'] = n
        self.salvar()

    def fim(self, ok, erro=''):
        self.d.update({'rodando': False, 'ok': ok, 'erro': erro,
                       'fim': dt.datetime.now().isoformat(timespec='seconds')})
        self.salvar(forcar=True)


def travar():
    os.makedirs(DADOS, exist_ok=True)
    fh = open(ARQ_TRAVA, 'a+')
    try:
        msvcrt.locking(fh.fileno(), msvcrt.LK_NBLCK, 1)
    except OSError:
        fh.close()
        return None
    return fh


# --------------------------------------------------------------------------------------------
# Execucao
# --------------------------------------------------------------------------------------------
def criar_fonte(args):
    if args.fonte == 'banco':
        return FonteBanco()
    kv = ler_env()
    ku, kp = 'PROTHEUS_%s_USER' % args.chave, 'PROTHEUS_%s_PASSWORD' % args.chave
    if not kv.get(ku) or not kv.get(kp):
        raise ErroCarga('Chaves %s / %s ausentes no .env.' % (ku, kp))
    base = args.base or (kv.get('PROTHEUS_BASE_URL') or 'http://192.168.1.140:8081/rest')
    return FonteApi(base, kv[ku], kv[kp], args.tenant, args.page_size, args.timeout)


def numeros_ok(valores):
    return sorted({re.sub(r'[^A-Za-z0-9]', '', v) for v in valores if v and re.sub(r'[^A-Za-z0-9]', '', v)})


def ler_tabela(fonte, spec, progresso=None):
    """Le a tabela; se ela for opcional e a leitura falhar, devolve None em vez de derrubar a carga."""
    try:
        return fonte.ler(spec, progresso)
    except Exception as e:  # noqa: BLE001 - so tabela opcional engole o erro
        if not spec.opcional:
            raise
        print('Aviso: %s não lida (%s).' % (spec.tabela, str(e)[:200]), flush=True)
        return None


def ler_em_lotes(fonte, chave, tabela, rotulo, campos, campo_in, valores, filtro=''):
    linhas = []
    for i in range(0, len(valores), 150):
        lote = valores[i:i + 150]
        where = '%s IN (%s)' % (campo_in, ','.join("'%s'" % v for v in lote))
        if filtro:
            where += ' AND ' + filtro
        linhas += fonte.ler(Tabela(chave, tabela, rotulo, campos, where))
    return linhas


def confirmar_titulos(fonte, t, st, passo):
    """Titulos antigos (emitidos antes da janela lida) de notas do ano: sem isto, nota lancada em
    2026 com titulo de 2024 apareceria como sem titulo."""
    st.etapa('Confirmando títulos de notas sem par', 'SE1/SE2', passo)
    se1 = {(r['E1_FILIAL'], r['E1_PREFIXO'], r['E1_NUM'], r['E1_CLIENTE']) for r in t['SE1']}
    ped = {}
    for r in t['SD2']:
        ped.setdefault((r['D2_FILIAL'], r['D2_DOC'], r['D2_SERIE']), r['D2_PEDIDO'])
    ped_tem = {(r['E1_FILIAL'], r['E1_NUM']) for r in t['SE1'] if r['E1_PREFIXO'] == 'PED'}
    nums = []
    for r in t['SF2']:
        p = ped.get((r['F2_FILIAL'], r['F2_DOC'], r['F2_SERIE']), '')
        if r['F2_DUPL'] and (r['F2_FILIAL'], r['F2_PREFIXO'], r['F2_DUPL'], r['F2_CLIENTE']) not in se1 \
                and (r['F2_FILIAL'], p) not in ped_tem:
            nums += [r['F2_DUPL'], p]
    t['SE1_CONF'] = ler_em_lotes(fonte, 'SE1_CONF', 'SE1', 'Títulos a receber (confirmação)',
                                 [('E1_FILIAL', 'C'), ('E1_PREFIXO', 'C'), ('E1_NUM', 'C'), ('E1_CLIENTE', 'K')],
                                 'E1_NUM', numeros_ok(nums)) if nums else []
    se2 = {(r['E2_FILIAL'], r['E2_PREFIXO'], r['E2_NUM'], r['E2_FORNECE'], r['E2_LOJA']) for r in t['SE2']}
    nums = [r['F1_DUPL'] for r in t['SF1'] if r['F1_DUPL'] and
            (r['F1_FILIAL'], r['F1_PREFIXO'], r['F1_DUPL'], r['F1_FORNECE'], r['F1_LOJA']) not in se2]
    t['SE2_CONF'] = ler_em_lotes(fonte, 'SE2_CONF', 'SE2', 'Títulos a pagar (confirmação)',
                                 [('E2_FILIAL', 'C'), ('E2_PREFIXO', 'C'), ('E2_NUM', 'C'), ('E2_FORNECE', 'K'),
                                  ('E2_LOJA', 'K')], 'E2_NUM', numeros_ok(nums)) if nums else []
    print('Confirmação: %d títulos a receber e %d a pagar fora da janela' % (len(t['SE1_CONF']), len(t['SE2_CONF'])),
          flush=True)


def gravar_usuarios(fonte):
    """Atualiza usuarios.json (quem e de qual grupo) para o login da tela. Falha aqui nao derruba a carga."""
    try:
        us = fonte.ler_usuarios()
    except ErroCarga as e:
        print('Aviso: lista de usuários não lida (%s); o login segue com a lista anterior.' % e, flush=True)
        return False
    if not us:
        print('Aviso: esta fonte não lê os grupos de usuários; o login segue com a lista anterior.', flush=True)
        return False
    gravar_json(ARQ_USUARIOS, {'gerado': dt.datetime.now().isoformat(timespec='seconds'), 'fonte': fonte.nome,
                               'usuarios': us})
    print('Usuários do Protheus: %d ativos gravados em %s.' % (len(us), ARQ_USUARIOS), flush=True)
    return True


def carregar(args):
    fonte = criar_fonte(args)
    hoje = dt.date.today()
    desde = args.desde or '%d0101' % hoje.year
    desde_fin = '%d0101' % (int(desde[:4]) - 1)
    specs = especificacoes(desde, desde_fin)
    total = len(specs) + 4
    st = Status(fonte.nome, total)
    t0 = time.time()
    t = {}
    resumo = []
    try:
        for i, spec in enumerate(specs, 1):
            st.etapa('Lendo %s' % spec.rotulo, spec.tabela, i)
            a = time.time()
            t[spec.chave] = ler_tabela(fonte, spec, st.linhas)
            n = len(t[spec.chave]) if t[spec.chave] is not None else 0
            resumo.append({'tabela': spec.tabela, 'rotulo': spec.rotulo, 'linhas': n,
                           'segundos': round(time.time() - a, 1), 'lida': t[spec.chave] is not None})
            print('%-4s %-40s %7d linhas %6.1fs%s' % (spec.tabela, spec.rotulo, n, time.time() - a,
                                                      '' if t[spec.chave] is not None else ' (NAO LIDA)'), flush=True)
        regra_trib = defaultdict(set)
        for r in t['F2B']:
            regra_trib[r['F2B_TRIB']].add(r['F2B_REGRA'])
        t['_COD_CBS'] = regra_trib.get('CBSFED', set()) or {'TR0001'}
        t['_COD_IBS'] = regra_trib.get('IBSEST', set()) or {'TR0002'}
        t['_COD_MUN'] = regra_trib.get('IBSMUN', set()) or {'TR0003'}
        # p1: produtos listados um a um em perfil de produto cuja regra de IBS/CBS usa classificacao reduzida
        esc = {r['CJ2_CODIGO']: r['CJ2_CSTCCT'] for r in t['CJ2']}
        todos = {r['F24_CODIGO'] for r in t['F24']}
        perf_red = sorted({r['F2B_PERFPR'] for r in t['F2B'] if r['F2B_TRIB'] in TRIB_NOME and r['F2B_PERFPR'] not in todos
                           and esc.get(r['F2B_CODESC'], '000001') != '000001'})
        t['F24_EXPL_REDUZ'] = set()
        if perf_red:
            s = Tabela('F24_RED', 'F24', 'Perfis de produto com redução', [('F24_CODIGO', 'C'), ('F24_CDPROD', 'K')],
                       'F24_CODIGO IN (%s)' % ','.join("'%s'" % re.sub(r'[^A-Za-z0-9]', '', p) for p in perf_red))
            t['F24_EXPL_REDUZ'] = {r['F24_CDPROD'] for r in fonte.ler(s)}
        for j, spec in enumerate(especificacoes_f2d(t['_COD_CBS'], t['_COD_IBS'],
                                                    t['_COD_CBS'] | t['_COD_IBS'] | t['_COD_MUN']), len(specs) + 1):
            st.etapa('Lendo %s' % spec.rotulo, spec.tabela, j)
            a = time.time()
            t[spec.chave] = ler_tabela(fonte, spec, st.linhas)
            n = len(t[spec.chave]) if t[spec.chave] is not None else 0
            resumo.append({'tabela': spec.tabela, 'rotulo': spec.rotulo, 'linhas': n,
                           'segundos': round(time.time() - a, 1), 'lida': t[spec.chave] is not None})
            print('%-4s %-40s %7d linhas %6.1fs%s' % (spec.tabela, spec.rotulo, n, time.time() - a,
                                                      '' if t[spec.chave] is not None else ' (NAO LIDA)'), flush=True)
        confirmar_titulos(fonte, t, st, total - 1)
        st.etapa('Calculando as verificações', '', total)
        agora = fonte.agora_servidor() or dt.datetime.now()
        verifs, aviso, cad = calcular(t, desde, agora)
        filiais = sorted({ln['f'] for v in verifs for ln in v['linhas'] if ln['f']})
        retrato = {'versao': VERSAO, 'gerado': agora.isoformat(timespec='seconds'),
                   'gerado_relogio_local': dt.datetime.now().isoformat(timespec='seconds'),
                   'fonte': fonte.nome, 'fonte_descricao': fonte.descricao(), 'chamadas': fonte.chamadas,
                   'duracao_s': round(time.time() - t0, 1), 'desde': desde, 'base': 'producao',
                   'filiais': filiais, 'tabelas': resumo, 'aviso': aviso, 'verificacoes': verifs}
        listas = {'grupos_trib': sorted({r['F7_GRTRIB'] for r in t['SF7'] if r['F7_GRTRIB']} |
                                        {r['B1_GRTRIB'] for r in t['SB1'] if r['B1_GRTRIB']}),
                  'ncm': sorted({r['YD_TEC'] for r in t['SYD'] if r['YD_TEC']})}
        gravar_json(ARQ_CADASTROS, {'versao': VERSAO, 'gerado': retrato['gerado'], 'abas': cad, 'listas': listas})
        gravar_json(ARQ_RETRATO, retrato)
        gravar_usuarios(fonte)
        st.fim(True)
        print('Retrato gravado em %s (%d verificações, %d chamadas, %.0fs).'
              % (ARQ_RETRATO, len(verifs), fonte.chamadas, time.time() - t0), flush=True)
        return 0
    except ErroCarga as e:
        st.fim(False, str(e))
        print('ERRO: %s' % e, file=sys.stderr, flush=True)
        return 1
    except Exception as e:  # noqa: BLE001 - registra qualquer falha no status para a tela mostrar
        st.fim(False, 'Falha inesperada: %s' % e)
        traceback.print_exc()
        return 1


def sondar(args):
    fonte = criar_fonte(args)
    if not isinstance(fonte, FonteApi):
        print('--sondar só vale para a fonte api.')
        return 2
    print('Base: %s | tenantId: %s | chave do .env: PROTHEUS_%s_*' % (fonte.base, args.tenant, args.chave))
    testes = [
        ('genericQuery SB1 (2 linhas)', ROTA_QUERY, {'tables': 'SB1', 'fields': 'B1_COD,B1_DESC,B1_POSIPI,B1_MSBLQL',
                                                     'filialFilter': 'false', 'page': 1, 'pageSize': 2}),
        ('genericQuery SF4 com where', ROTA_QUERY, {'tables': 'SF4', 'fields': 'F4_FILIAL,F4_CODIGO,F4_PISCRED',
                                                    'where': "F4_CODIGO>='001'", 'filialFilter': 'false',
                                                    'page': 1, 'pageSize': 1000}),
        ('genericQuery SD2 data', ROTA_QUERY, {'tables': 'SD2', 'fields': 'D2_FILIAL,D2_DOC,D2_EMISSAO,D2_TOTAL',
                                               'where': "D2_EMISSAO>='20261201'", 'filialFilter': 'false',
                                               'page': 1, 'pageSize': 2}),
        ('genericList SB1 (2 linhas)', ROTA_LIST, {'alias': 'SB1', 'fields': 'B1_COD,B1_DESC', 'filialFilter': 'false',
                                                   'page': 1, 'pageSize': 2}),
    ]
    codigo = 0
    for nome, rota, params in testes:
        a = time.time()
        try:
            j = fonte.get(rota, params)
            itens = j.get('items') if isinstance(j, dict) else None
            print('\n== %s: OK em %.1fs' % (nome, time.time() - a))
            print('   chaves da resposta: %s' % (sorted(j.keys()) if isinstance(j, dict) else type(j).__name__))
            if isinstance(j, dict):
                print('   hasNext=%s remainingRecords=%s itens=%s' % (j.get('hasNext'), j.get('remainingRecords'),
                                                                     len(itens or [])))
            if itens:
                print('   primeiro item: %s' % json.dumps(itens[0], ensure_ascii=False)[:400])
        except ErroCarga as e:
            codigo = 1
            print('\n== %s: FALHOU em %.1fs\n   %s' % (nome, time.time() - a, e))
            if 'HTTP 401' in str(e):
                break
    print('\nData do servidor: %s' % fonte.agora_servidor())
    return codigo


def main():
    try:
        sys.stdout.reconfigure(encoding='utf-8', errors='replace')
        sys.stderr.reconfigure(encoding='utf-8', errors='replace')
    except AttributeError:
        pass
    ap = argparse.ArgumentParser(description='Carga do Validador Fiscal (só leitura).')
    ap.add_argument('--fonte', choices=['api', 'banco'], default='api')
    ap.add_argument('--chave', default='REST', help='sufixo das chaves PROTHEUS_<CHAVE>_USER/PASSWORD do .env')
    ap.add_argument('--base', default='', help='URL do REST (padrão: PROTHEUS_BASE_URL do .env)')
    ap.add_argument('--tenant', default='01,01')
    ap.add_argument('--page-size', type=int, default=1000)
    ap.add_argument('--timeout', type=int, default=180)
    ap.add_argument('--desde', default='', help='aaaammdd; padrão 1o de janeiro do ano corrente')
    ap.add_argument('--sondar', action='store_true')
    ap.add_argument('--usuarios', action='store_true', help='so atualiza a lista de usuarios e grupos (login da tela)')
    ap.add_argument('--log', action='store_true', help='grava a saida em carga.log (tarefa agendada, sem janela)')
    args = ap.parse_args()
    if args.log:
        os.makedirs(DADOS, exist_ok=True)
        fh = open(os.path.join(DADOS, 'carga.log'), 'a', encoding='utf-8', buffering=1)
        fh.write('\n=== %s carga agendada (%s)\n' % (dt.datetime.now().isoformat(timespec='seconds'), args.fonte))
        sys.stdout = sys.stderr = fh
    if args.desde and not re.match(r'^\d{8}$', args.desde):
        ap.error('--desde deve ser aaaammdd')
    if args.sondar:
        try:
            return sondar(args)
        except ErroCarga as e:
            print('ERRO: %s' % e)
            return 1
    if args.usuarios:
        try:
            os.makedirs(DADOS, exist_ok=True)
            return 0 if gravar_usuarios(criar_fonte(args)) else 1
        except ErroCarga as e:
            print('ERRO: %s' % e)
            return 1
    trava = travar()
    if trava is None:
        print('Já existe uma carga em andamento.', file=sys.stderr)
        return 4
    try:
        return carregar(args)
    except ErroCarga as e:
        Status(args.fonte, 0).fim(False, str(e))
        print('ERRO: %s' % e, file=sys.stderr)
        return 1
    finally:
        trava.close()


if __name__ == '__main__':
    sys.exit(main())
