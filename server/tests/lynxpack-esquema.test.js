// El esquema de LynxPack en `migration` (el delta que corre en prod) y en
// `sql` (el esquema completo), leído como texto: sin base de datos.
//
// Lo que se defiende: los índices que sostienen la idempotencia del alta y
// del cobro están declarados en los dos archivos (se habían ido al pasar
// `migration` a delta), y ninguna columna de LynxPack se agrega con la
// restricción dentro del ADD COLUMN IF NOT EXISTS, que en PG10 la duplica en
// cada corrida. La prueba en PG10 de verdad se hace a mano en un contenedor
// descartable (ver el commit).

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const ARCHIVOS = {
  migration: fs.readFileSync(path.join(__dirname, "../migration"), "utf8"),
  sql: fs.readFileSync(path.join(__dirname, "../sql"), "utf8"),
};

// Sin comentarios, para que un "CHECK" o un nombre citado en un comentario
// no cuente como declarado.
const sinComentarios = (texto) => texto.replace(/--[^\n]*/g, "");

const INDICES_UNICOS = [
  "ux_lynxpack_orders_idem",
  "ux_lynxpack_payments_mp",
  "ux_lynxpack_payments_aprobado",
  "ux_lynxpack_payments_abierto",
];

for (const [nombre, texto] of Object.entries(ARCHIVOS)) {
  const limpio = sinComentarios(texto);

  test(`${nombre}: declara los índices únicos del alta y del cobro`, () => {
    for (const indice of INDICES_UNICOS) {
      assert.match(
        limpio,
        new RegExp(`CREATE UNIQUE INDEX IF NOT EXISTS ${indice}\\b`),
        `${nombre} no declara ${indice}`
      );
    }
  });

  // LYNX-PAY-03: un índice único del cobro no puede quedar sin crear con un
  // NOTICE que nadie lee. Ninguno va dentro de un bloque que ataje
  // unique_violation: con repetidos, la migración tiene que dar ERROR.
  test(`${nombre}: los índices únicos del alta y del cobro no atajan unique_violation`, () => {
    const bloques = limpio.match(/DO \$\$[\s\S]*?END \$\$;/g) ?? [];
    for (const indice of INDICES_UNICOS) {
      const atajado = bloques.filter((b) => b.includes(indice) && /EXCEPTION\s+WHEN\s+unique_violation/i.test(b));
      assert.deepEqual(atajado, [], `${nombre}: ${indice} se saltea en silencio si hay repetidos`);
    }
  });

  test(`${nombre}: ninguna columna de LynxPack trae REFERENCES o CHECK dentro del ADD COLUMN IF NOT EXISTS`, () => {
    const sentencias = limpio.match(/ALTER TABLE\s+(?:public\.)?lynxpack_\w+[^;]*;/g) ?? [];
    const enLinea = sentencias.filter(
      (s) => /ADD COLUMN IF NOT EXISTS/i.test(s) && /\b(REFERENCES|CHECK)\b/i.test(s)
    );

    assert.deepEqual(enLinea, []);
  });

  test(`${nombre}: alertas de cobro, estados de reembolso y valor declarado de la cotización`, () => {
    for (const columna of ["alerta", "alerta_resuelta_at", "alerta_resuelta_por"]) {
      assert.match(
        limpio,
        new RegExp(`ALTER TABLE public\\.lynxpack_payments ADD COLUMN IF NOT EXISTS ${columna}\\b`),
        `${nombre} no agrega lynxpack_payments.${columna}`
      );
    }

    assert.match(limpio, /ALTER TABLE public\.lynxpack_quotes ADD COLUMN IF NOT EXISTS declared_value\b/);

    const check = limpio.match(/ADD CONSTRAINT lynxpack_payments_status_check\s+CHECK \(([^;]*)\);/);
    assert.ok(check, `${nombre} no rehace el CHECK de lynxpack_payments.status`);
    for (const estado of ["iniciado", "aprobado", "rechazado", "pendiente", "cancelado", "reembolsado", "contracargo"]) {
      assert.ok(check[1].includes(`'${estado}'`), `falta '${estado}' en el CHECK de ${nombre}`);
    }
  });
}
