import { linkifyText } from "./linkify";

test("sin URL: un solo tramo de texto", () => {
  expect(linkifyText("hola, ¿cómo va?")).toEqual([{ type: "text", value: "hola, ¿cómo va?" }]);
});

test("una URL en medio del texto", () => {
  expect(linkifyText("mirá esto: https://wynflex.com.ar/envios/123 y avisame")).toEqual([
    { type: "text", value: "mirá esto: " },
    { type: "link", value: "https://wynflex.com.ar/envios/123" },
    { type: "text", value: " y avisame" },
  ]);
});

test("la puntuación final de la oración no entra en el enlace", () => {
  expect(linkifyText("ver https://wynflex.com.ar/a.")).toEqual([
    { type: "text", value: "ver " },
    { type: "link", value: "https://wynflex.com.ar/a" },
    { type: "text", value: "." },
  ]);
});

test("dos URL separadas", () => {
  expect(linkifyText("a https://a.com b https://b.com c")).toEqual([
    { type: "text", value: "a " },
    { type: "link", value: "https://a.com" },
    { type: "text", value: " b " },
    { type: "link", value: "https://b.com" },
    { type: "text", value: " c" },
  ]);
});

test("texto vacío: sin tramos", () => {
  expect(linkifyText("")).toEqual([]);
});
