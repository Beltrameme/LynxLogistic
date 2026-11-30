// Reglas puras de la etiqueta propia: el código, su dígito verificador y el
// parser. Sin base: son las que tienen que valer siempre.

const test = require("node:test");
const assert = require("node:assert/strict");

const labels = require("../current/delivery/labelService");

test("el código sale de la secuencia, con prefijo LP y dígito verificador", () => {
  assert.equal(labels.codeFromSequence(1), "LP00000001" + labels.checkDigit("00000001"));
  assert.match(labels.codeFromSequence(1), /^LP\d{9}$/);
  assert.notEqual(labels.codeFromSequence(1), labels.codeFromSequence(2));
});

test("el QR lleva el mismo prefijo que la estantería, con otra palabra", () => {
  const c = labels.codeFromSequence(7);
  assert.equal(labels.qrPayload(c), "LYNX:PKG:" + c);
  assert.equal(labels.parsePackageCode(labels.qrPayload(c)), c);
});

test("un dígito mal tipeado NO cae sobre otro envío", () => {
  const c = labels.codeFromSequence(123);
  for (let i = 2; i < c.length; i++) {
    const cambiado = c.slice(0, i) + String((Number(c[i]) + 1) % 10) + c.slice(i + 1);
    if (cambiado === c) continue;
    assert.equal(labels.parsePackageCode(cambiado), null, `${cambiado} no debería ser válido`);
  }
});

test("se acepta como lo dicta un humano: minúsculas, espacios y guiones", () => {
  const c = labels.codeFromSequence(4321);
  assert.equal(labels.parsePackageCode(c.toLowerCase()), c);
  assert.equal(labels.parsePackageCode(` ${c.slice(0, 4)}-${c.slice(4)} `), c);
  assert.equal(labels.parsePackageCode(`lynx:pkg:${c.toLowerCase()}`), c);
});

test("no se confunde con las otras dos etiquetas del circuito", () => {
  assert.equal(labels.parsePackageCode("47741557287"), null, "tracking de Mercado Libre");
  assert.equal(labels.parsePackageCode('{"id":"47763042916","sender_id":"183920531"}'), null, "etiqueta de ML");
  assert.equal(labels.parsePackageCode("LYNX:SHELF:a9e527fd-ddf2-8ca0-ad9b-0764551cd0f7"), null, "estantería");
  assert.equal(labels.parsePackageCode(""), null);
  assert.equal(labels.parsePackageCode(null), null);
});

test("la etiqueta dibuja el código, el destinatario y el CP en grande", () => {
  const svg = labels.labelSvg({
    lynx_code: "LP000000018", store: "Tienda Uno", receiver: "Ana Pérez",
    direccion: "Calle 1", postal_code_norm: "1425",
  });
  assert.match(svg, /^<svg /);
  assert.ok(svg.includes("LP000000018"));
  assert.ok(svg.includes("CP 1425"));
  assert.ok(svg.includes("Ana Pérez"));
});

test("la etiqueta escapa lo que escribió el vendedor", () => {
  const svg = labels.labelSvg({ lynx_code: "LP000000018", receiver: "Ana & <script>", postal_code_norm: "1425" });
  assert.ok(!svg.includes("<script>"));
  assert.ok(svg.includes("&amp;"));
});

test("distingue «no es nuestra» de «es nuestra pero mal escrita»", () => {
  const c = labels.codeFromSequence(88);
  const malo = c.slice(0, -1) + String((Number(c.slice(-1)) + 1) % 10);

  assert.equal(labels.looksLikePackageCode(labels.qrPayload(malo)), true, "empieza con LP: quiso ser nuestra");
  assert.equal(labels.parsePackageCode(malo), null, "pero no pasa el verificador");

  assert.equal(labels.looksLikePackageCode("47741557287"), false, "tracking de ML");
  assert.equal(labels.looksLikePackageCode("LYNX:SHELF:a9e527fd"), false, "estantería");
  assert.equal(labels.looksLikePackageCode(""), false);
});
