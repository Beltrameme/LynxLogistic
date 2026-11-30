import React from "react";
import { render } from "@testing-library/react";
import Avatar from "./Avatar";

test("muestra las iniciales del nombre", () => {
  const { getByText } = render(<Avatar name="Juan Pérez" />);
  expect(getByText("JP")).toBeInTheDocument();
});

test("sin nombre, el signo de pregunta", () => {
  const { getByText } = render(<Avatar name={null} />);
  expect(getByText("?")).toBeInTheDocument();
});

test("es decorativo: aria-hidden, no agrega texto al accessibility tree", () => {
  const { container } = render(<Avatar name="Ana" />);
  expect(container.querySelector("span")).toHaveAttribute("aria-hidden", "true");
});
