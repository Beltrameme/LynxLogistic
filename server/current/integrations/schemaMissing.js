// 42P01 = la tabla no existe: el código está desplegado pero no se corrió
// server/migration. Las rutas de integraciones lo informan así (503) para
// que la pantalla de monitoreo lo diga claro en vez de un error genérico.

const SCHEMA_MISSING = Object.freeze({
  ok: false,
  code: "SCHEMA_MISSING",
  error: "Faltan las tablas de la integración: hay que correr server/migration.",
});

function isSchemaMissing(err) {
  return err?.code === "42P01";
}

module.exports = { SCHEMA_MISSING, isSchemaMissing };
