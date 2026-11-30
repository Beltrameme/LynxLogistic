// Columna QR de Lista de envíos: el QR de la etiqueta de ML guardado por el
// servidor, chico en la tabla y grande al tocarlo.
import React from "react";
import { act, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import LabelQrCell, { LabelQr, useLabelQrs } from "./LabelQrCell";
import { authFetch } from "../../lib/authFetch";

jest.mock("../../lib/authFetch", () => ({ authFetch: jest.fn() }));
const mockAuthFetch = authFetch as jest.MockedFunction<typeof authFetch>;

const PAYLOAD = '{"id":"45000000001","sender_id":1000002,"hash_code":"abc","security_digit":"0"}';
const QR: LabelQr = { delivery_id: 7, payload: PAYLOAD, source: "ml_label", obtained_at: "2026-11-03T13:05:00Z", svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"></svg>' };

// El servidor de mentira: devuelve el QR del 7 solo si se lo pidieron.
const okResponse = async (path: string) => {
  const ids = new URL(path, "http://x").searchParams.get("ids")!.split(",").map(Number);
  return { ok: true, status: 200, json: async () => ({ ok: true, qrs: ids.includes(7) ? [QR] : [] }) } as any;
};

beforeEach(() => mockAuthFetch.mockReset());

test("sin QR queda el casillero de siempre, sin botón", () => {
  render(<LabelQrCell tracking="45000000001" />);
  expect(screen.getByTitle("Todavía no hay QR de la etiqueta de Mercado Libre")).toBeInTheDocument();
  expect(screen.queryByRole("button")).not.toBeInTheDocument();
});

test("con QR muestra el dibujo y al tocarlo lo abre grande, con el texto y de dónde salió", () => {
  const rowClick = jest.fn();
  render(<div onClick={rowClick}><LabelQrCell qr={QR} tracking="45000000001" /></div>);
  fireEvent.click(screen.getByRole("button", { name: "Ver el QR de la etiqueta del envío 45000000001" }));
  expect(rowClick).not.toHaveBeenCalled(); // no abre el detalle del envío
  const dialog = screen.getByRole("dialog", { name: "QR de la etiqueta" });
  expect(dialog).toHaveTextContent("Envío 45000000001");
  expect(dialog).toHaveTextContent("Bajado de Mercado Libre");
  expect(dialog).toHaveTextContent(PAYLOAD);
  expect(screen.getByAltText("QR de la etiqueta del envío 45000000001").getAttribute("src")).toMatch(/^data:image\/svg\+xml/);
  fireEvent.click(screen.getByRole("button", { name: "Cerrar" }));
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
});

test("useLabelQrs pide solo los de la página, una vez, y otra vez al recargar la lista", async () => {
  mockAuthFetch.mockImplementation(okResponse);
  const { result, rerender } = renderHook(({ ids, reload }) => useLabelQrs(ids, "tok", reload), { initialProps: { ids: [7, 8], reload: 1 } });
  await waitFor(() => expect(result.current[7]?.payload).toBe(PAYLOAD));
  expect(mockAuthFetch).toHaveBeenCalledWith("/v2/deliveries/label-qr?ids=7,8", { token: "tok" });

  rerender({ ids: [7, 8], reload: 1 }); // misma página: no vuelve a pedir
  rerender({ ids: [8, 9], reload: 1 }); // página nueva: solo el 9
  await waitFor(() => expect(mockAuthFetch).toHaveBeenCalledTimes(2));
  expect(mockAuthFetch).toHaveBeenLastCalledWith("/v2/deliveries/label-qr?ids=9", { token: "tok" });

  await act(async () => { rerender({ ids: [8, 9], reload: 2 }); }); // la lista se recargó
  await waitFor(() => expect(mockAuthFetch).toHaveBeenCalledTimes(3));
  expect(mockAuthFetch).toHaveBeenLastCalledWith("/v2/deliveries/label-qr?ids=8,9", { token: "tok" });
});

test("useLabelQrs: si falla, no rompe y lo vuelve a pedir la próxima vez", async () => {
  mockAuthFetch.mockImplementationOnce(async () => ({ ok: false, status: 500, json: async () => ({ ok: false }) }) as any);
  mockAuthFetch.mockImplementation(okResponse);
  const { result, rerender } = renderHook(({ ids }) => useLabelQrs(ids, "tok", 1), { initialProps: { ids: [7] } });
  await waitFor(() => expect(mockAuthFetch).toHaveBeenCalledTimes(1));
  expect(result.current[7]).toBeUndefined();
  rerender({ ids: [8] });
  await waitFor(() => expect(mockAuthFetch).toHaveBeenCalledTimes(2));
  expect(result.current[7]).toBeUndefined();
  rerender({ ids: [7] });
  await waitFor(() => expect(result.current[7]?.payload).toBe(PAYLOAD));
  expect(mockAuthFetch).toHaveBeenLastCalledWith("/v2/deliveries/label-qr?ids=7", { token: "tok" });
});
