// Middleware de autenticacao JWT. So usuario interno da intranet.
//
// JWT vem APENAS via header Authorization: Bearer <token>.
// Aceitar via querystring (?token=) vazava o token em logs do Nginx, Referer
// headers e historico do browser. Pra abrir PDFs em nova aba, gere URL de
// curto prazo no backend em vez de embutir o JWT na URL.
//
// SELECT enumerado: nao traz SENHA (bcrypt) nem blobs do cofre. Antes era
// SELECT *, expondo esses dados em req.user[0] e correndo risco de vazar se
// algum endpoint imprudente fizer res.json({ user: req.user[0] }).

module.exports = (app) => {
  const { Jwt, Pg } = app.services;

  return async (req, res, next) => {
    try {
      let token = null;
      if (req.headers.authorization && req.headers.authorization.split(' ')[0].toLowerCase() === 'bearer') {
        token = req.headers.authorization.split(' ')[1];
      }
      if (!token) return res.status(401).send('Invalid token');

      var decoded = Jwt.verify(token);
      if (!decoded?.id) return res.status(401).send('Invalid token');

      // So usuario interno: o id do token e conferido contra tab_intranet_usr, a mesma
      // tabela das permissoes. SELECT enumerado pra nao trazer SENHA/cofre_*.
      if (decoded.type !== 'usuario') return res.status(401).send('Invalid token');
      req.user = await Pg.connectAndQuery(
        `SELECT id, nome, email, matricula, ativo, codigo_protheus, ramal
           FROM tab_intranet_usr WHERE id = @id AND ativo = true`,
        { id: decoded.id }
      );

      if (!req.user || req.user.length === 0) {
        return res.status(401).send('Invalid token');
      }

      next();
    } catch (err) {
      console.error('Error verifying token:', err.message);
      return res.status(401).send('Invalid token');
    }
  };
};
