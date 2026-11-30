// El esquema del remitente de LynxPack, leído como texto (sin base). En
// PG10 (prod) un REFERENCES o un CHECK escrito dentro del ADD COLUMN IF NOT
// EXISTS se vuelve a crear en cada corrida (_fkey1, _check1…): la restricción
// va aparte, en un bloque DO. La prueba en PG10 de verdad se hace a mano en
// un contenedor descartable (ver el commit).

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const leer = (archivo) => fs.readFileSync(path.join(__dirname, "..", archivo), "utf8").replace(/--[^\n]*/g, "");

const conRestriccionEnLinea = (texto) =>
  (texto.match(/ALTER TABLE[^;]*;/g) ?? []).filter(
    (s) => /ADD COLUMN IF NOT EXISTS/i.test(s) && /\b(REFERENCES|CHECK)\b/i.test(s)
  );

test("el delta: ninguna columna trae REFERENCES o CHECK dentro del ADD COLUMN IF NOT EXISTS", () => {
  assert.deepEqual(conRestriccionEnLinea(leer("migration")), []);
});

test("lynxpack_orders.store_id: la columna sola y la FK en un DO, en el delta y en sql", () => {
  for (const archivo of ["migration", "sql"]) {
    const texto = leer(archivo);
    assert.match(texto, /ALTER TABLE public\.lynxpack_orders ADD COLUMN IF NOT EXISTS store_id INTEGER;/, archivo);
    assert.match(texto, /ADD CONSTRAINT lynxpack_orders_store_id_fkey\s+FOREIGN KEY \(store_id\) REFERENCES public\.store_data\(id\) ON DELETE SET NULL/, archivo);
    assert.match(texto, /'\^lynxpack_orders_store_id_fkey\[0-9\]\*\$'/, archivo);
  }
});
