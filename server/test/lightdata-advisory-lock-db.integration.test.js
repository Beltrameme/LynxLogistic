// Prueba el advisory lock de Postgres que protege al poller de Lightdata
// contra dos INSTANCIAS del backend corriendo el mismo tick a la vez (el
// guard `running` en memoria de lightdataJob.js solo protege dentro de UN
// proceso). Usa dos conexiones reales del mismo pool para simular dos
// procesos distintos intentando tomar el mismo lock.
const test = require("node:test");
const assert = require("node:assert/strict");

require("dotenv").config();
const { pool } = require("../config/database");
const { withAdvisoryLock } = require("../legacy/lightdata/lightdataJob");

let dbAvailable = true;

test.before(async () => {
  try {
    await pool.query("SELECT 1");
  } catch {
    dbAvailable = false;
  }
});

test.after(async () => {
  if (!dbAvailable) return;
  await pool.end();
});

test("withAdvisoryLock - una segunda instancia no puede tomar el mismo lock mientras la primera lo sostiene", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");

  let releaseFirst;
  const firstHeld = new Promise((resolve) => {
    releaseFirst = resolve;
  });

  const firstPromise = withAdvisoryLock(pool, "test_lock_concurrencia", async () => {
    // Mantiene el lock tomado hasta que el test explícitamente lo libere,
    // simulando un tick en curso.
    await firstHeld;
    return "primero-completo";
  });

  // Le da margen real a la primera llamada para que efectivamente tome el
  // lock (pg_try_advisory_lock) antes de que la segunda lo intente.
  await new Promise((r) => setTimeout(r, 50));

  const second = await withAdvisoryLock(pool, "test_lock_concurrencia", async () => "segundo-no-deberia-correr");
  assert.equal(second.locked, false, "una segunda instancia debe fallar en tomar el lock mientras la primera lo sostiene");
  assert.equal(second.result, undefined);

  releaseFirst();
  const first = await firstPromise;
  assert.equal(first.locked, true);
  assert.equal(first.result, "primero-completo");

  // Liberado el primero, un tercer intento ahora sí debe poder tomarlo.
  const third = await withAdvisoryLock(pool, "test_lock_concurrencia", async () => "tercero-ok");
  assert.equal(third.locked, true);
  assert.equal(third.result, "tercero-ok");
});

test("withAdvisoryLock - claves distintas no se pisan entre sí", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");

  let releaseA;
  const heldA = new Promise((resolve) => {
    releaseA = resolve;
  });
  const a = withAdvisoryLock(pool, "test_lock_a", async () => {
    await heldA;
    return "a";
  });
  await new Promise((r) => setTimeout(r, 50));

  const b = await withAdvisoryLock(pool, "test_lock_b", async () => "b");
  assert.equal(b.locked, true, "una clave distinta no debe verse bloqueada por el lock de otra clave");

  releaseA();
  await a;
});
