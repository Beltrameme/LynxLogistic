import { selfieSegura } from "./selfie";

// B17: se mostraba cualquier URL que cargara el chofer.
test("la selfie se muestra solo si es del Storage de la app o una imagen en línea chica", () => {
  expect(selfieSegura("https://firebasestorage.googleapis.com/v0/b/lynx-mobile-7d96b.firebasestorage.app/o/selfies%2F12.jpg?alt=media&token=x")).toBe(true);
  expect(selfieSegura("data:image/jpeg;base64,/9j/4AAQ")).toBe(true);
  expect(selfieSegura(`data:image/png;base64,${"A".repeat(300_001)}`)).toBe(false);
  expect(selfieSegura("data:image/svg+xml;base64,PHN2Zz4=")).toBe(false);
  expect(selfieSegura("https://otro-servidor.com/foto.jpg")).toBe(false);
  expect(selfieSegura("https://firebasestorage.googleapis.com/v0/b/otro-proyecto.appspot.com/o/x.jpg")).toBe(false);
  expect(selfieSegura("/uploads/foto.jpg")).toBe(false);
  expect(selfieSegura(null)).toBe(false);
});
