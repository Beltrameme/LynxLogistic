import { colorForKey, getInitials } from "./chatColors";

test("getInitials: hasta dos palabras, mayúsculas; sin nombre, signo de pregunta", () => {
  expect(getInitials("Juan Pérez")).toBe("JP");
  expect(getInitials("Lynx")).toBe("L");
  expect(getInitials("tienda uno dos")).toBe("TU");
  expect(getInitials("")).toBe("?");
  expect(getInitials(null)).toBe("?");
  expect(getInitials("   ")).toBe("?");
});

test("colorForKey: siempre el mismo color para la misma clave, y distinto para claves distintas", () => {
  const a1 = colorForKey("Juan Pérez");
  const a2 = colorForKey("Juan Pérez");
  expect(a1).toEqual(a2);
  const b = colorForKey("Ana Gómez");
  // No exigimos que sean distintos siempre (hay colisiones posibles con 8
  // colores), pero con estas dos claves concretas lo son: fija la paleta.
  expect(a1).not.toEqual(b);
});

test("colorForKey: nunca rompe con una clave vacía", () => {
  expect(() => colorForKey("")).not.toThrow();
});
