import { textTooltip } from "./leafletText";

describe("textTooltip", () => {
  test("el texto queda como texto: un label con HTML no crea elementos", () => {
    const el = textTooltip(`1. Entrega · <img src=x onerror="alert(1)"> & <b>calle</b>`);
    expect(el.tagName).toBe("SPAN");
    expect(el.textContent).toBe(`1. Entrega · <img src=x onerror="alert(1)"> & <b>calle</b>`);
    expect(el.children.length).toBe(0);
    expect(el.querySelector("img")).toBeNull();
    expect(el.innerHTML).toContain("&lt;img");
  });
});
