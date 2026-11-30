import React from "react";
import { render } from "@testing-library/react";
import { FullBleedProvider, useFullBleedPage } from "./fullBleedPage";

function Pagina() {
  useFullBleedPage();
  return <div>contenido</div>;
}

test("una pantalla que pide pantalla completa avisa al montarse y al desmontarse", () => {
  const setFullBleed = jest.fn();
  const { unmount } = render(<FullBleedProvider value={setFullBleed}><Pagina /></FullBleedProvider>);
  expect(setFullBleed).toHaveBeenCalledWith(true);
  unmount();
  expect(setFullBleed).toHaveBeenLastCalledWith(false);
});

test("sin ningún proveedor, no rompe (usa el valor por defecto, que no hace nada)", () => {
  expect(() => render(<Pagina />)).not.toThrow();
});
