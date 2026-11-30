import { waNumero } from "./waNumero";

// B18: el «15» se sacaba aunque fuera parte del número.
test("el 15 se saca solo si está de más", () => {
  expect(waNumero("11 4515 1234")).toBe("5491145151234");
  expect(waNumero("11 15 4515 1234")).toBe("5491145151234");
  expect(waNumero("011 15 4515-1234")).toBe("5491145151234");
  expect(waNumero("0221 15 456 7890")).toBe("5492214567890");
  expect(waNumero("2954 15 123456")).toBe("5492954123456");
  expect(waNumero("(0291) 15-412-3456")).toBe("5492914123456");
});

test("con el código de país, con y sin el 9", () => {
  expect(waNumero("+54 9 11 4515 1234")).toBe("5491145151234");
  expect(waNumero("+54 11 4515 1234")).toBe("5491145151234");
  expect(waNumero("+54 11 15 4515 1234")).toBe("5491145151234");
});
