// `external_token` nunca sale en una respuesta de listado/detalle genérico:
// ya existe un camino dedicado para leerlo (GET/POST /v2/stores/:id/external-token,
// usado por el modal de Stores). Se lo saca acá en JS (no en el SELECT) para
// no tener que mantener a mano la lista de columnas de store_data. Lo usan
// /v2/stores, /v2/accounts/:id/store y /v2/sellers/:id/store.
function stripExternalToken(row) {
  if (!row) return row;
  const { external_token, ...safe } = row;
  return safe;
}

module.exports = { stripExternalToken };
