// Cola de escaneo de Planta y del Baúl: lo que llega mientras un pedido está
// en vuelo no se pierde ni se pega al código anterior.
import { act, renderHook } from "@testing-library/react";
import { UNCONFIRMED, useScanQueue } from "./useScanQueue";
import { requestJson } from "./requestJson";

// Un `send` falso que deja cada pedido pendiente hasta que la prueba lo suelta.
function fakeSend() {
  const calls: { item: string; resolve: (v: any) => void; reject: (e: any) => void }[] = [];
  const send = jest.fn((item: string) => new Promise<string>((resolve, reject) => { calls.push({ item, resolve, reject }); }));
  return { calls, send };
}

const type = (result: any, text: string) => act(() => { result.current.setValue(text); });
const enter = (result: any) => act(() => { result.current.enter((code: string) => code); });

test("dos Enter con el primer pedido pendiente generan dos pedidos en orden y no se pierde nada", async () => {
  const { calls, send } = fakeSend();
  const onIdle = jest.fn();
  const { result } = renderHook(() => useScanQueue<string, string>(send, { onIdle }));

  type(result, " 4100001 ");
  enter(result);
  // el campo se vacía en el acto, sin esperar la respuesta
  expect(result.current.value).toBe("");
  type(result, "4100002");
  enter(result);
  expect(result.current.value).toBe("");
  expect(result.current.pending).toBe(2);
  // de a uno: el segundo sale recién cuando contesta el primero
  expect(send).toHaveBeenCalledTimes(1);
  expect(send).toHaveBeenLastCalledWith("4100001");

  await act(async () => { calls[0].resolve("A"); });
  expect(send).toHaveBeenCalledTimes(2);
  expect(send).toHaveBeenLastCalledWith("4100002");
  expect(result.current.pending).toBe(1);
  expect(onIdle).not.toHaveBeenCalled();

  await act(async () => { calls[1].resolve("B"); });
  expect(result.current.pending).toBe(0);
  expect(result.current.busy).toBe(false);
  expect(result.current.rows.map((r) => [r.code, r.result, r.error])).toEqual([["4100002", "B", null], ["4100001", "A", null]]);
  // la recarga va una sola vez, al vaciarse la cola
  expect(onIdle).toHaveBeenCalledTimes(1);
});

test("dos Enter antes del render: el segundo ve el campo vacío y no repite el código", () => {
  const { send } = fakeSend();
  const { result } = renderHook(() => useScanQueue<string, string>(send));
  type(result, "4100001");
  act(() => {
    result.current.enter((code: string) => code);
    result.current.enter((code: string) => code);
  });
  expect(send).toHaveBeenCalledTimes(1);
  expect(result.current.pending).toBe(1);
});

test("un error queda en la lista con su código y la cola sigue", async () => {
  const { calls, send } = fakeSend();
  const onError = jest.fn();
  const { result } = renderHook(() => useScanQueue<string, string>(send, { onError }));
  type(result, "MAL");
  enter(result);
  type(result, "4100002");
  enter(result);
  await act(async () => { calls[0].reject(new Error("No existe el envío")); });
  // el tercer argumento es la excepción tal cual (code/data de requestJson)
  expect(onError).toHaveBeenCalledWith("No existe el envío", "MAL", expect.objectContaining({ message: "No existe el envío" }));
  expect(send).toHaveBeenCalledTimes(2);
  await act(async () => { calls[1].resolve("B"); });
  expect(result.current.rows.map((r) => [r.code, r.error])).toEqual([["4100002", null], ["MAL", "No existe el envío"]]);
});

test("un 401 corta la cola: lo que faltaba queda listado sin mandarse", async () => {
  const { calls, send } = fakeSend();
  const onIdle = jest.fn();
  const { result } = renderHook(() => useScanQueue<string, string>(send, { onIdle }));
  for (const code of ["4100001", "4100002", "4100003"]) { type(result, code); enter(result); }
  await act(async () => { calls[0].reject(Object.assign(new Error("Sesión vencida"), { status: 401 })); });
  expect(send).toHaveBeenCalledTimes(1);
  expect(result.current.pending).toBe(0);
  expect(result.current.rows.map((r) => r.code)).toEqual(["4100003", "4100002", "4100001"]);
  expect(result.current.rows[0].error).toMatch(/No se envió/);
  expect(onIdle).not.toHaveBeenCalled();
});

/* ===== Lo que no tuvo respuesta sobrevive a la recarga (persistKey) ===== */

describe("con persistKey", () => {
  beforeEach(() => sessionStorage.clear());

  test("un 401 deja anotado lo que no tuvo respuesta; al volver a la pantalla aparece como «Sin confirmar» una sola vez", async () => {
    const { calls, send } = fakeSend();
    const first = renderHook(() => useScanQueue<string, string>(send, { persistKey: "scan:prueba" }));
    for (const code of ["4100001", "4100002", "4100003"]) { type(first.result, code); enter(first.result); }
    await act(async () => { calls[0].reject(Object.assign(new Error("Sesión vencida"), { status: 401 })); });
    first.unmount(); // authFetch recarga hacia el login

    const again = renderHook(() => useScanQueue<string, string>(send, { persistKey: "scan:prueba" }));
    expect(again.result.current.rows.map((r) => [r.code, r.error])).toEqual([
      ["4100003", UNCONFIRMED], ["4100002", UNCONFIRMED], ["4100001", UNCONFIRMED],
    ]);
    again.unmount();
    const third = renderHook(() => useScanQueue<string, string>(send, { persistKey: "scan:prueba" }));
    expect(third.result.current.rows).toEqual([]);
  });

  test("salir con la cola llena: vuelve lo que no se mandó, no lo que tuvo respuesta (aunque llegue después de salir)", async () => {
    const { calls, send } = fakeSend();
    const first = renderHook(() => useScanQueue<string, string>(send, { persistKey: "scan:prueba" }));
    for (const code of ["4100001", "4100002", "4100003"]) { type(first.result, code); enter(first.result); }
    await act(async () => { calls[0].resolve("A"); });
    first.unmount();
    await act(async () => { calls[1].resolve("B"); }); // el que estaba en vuelo contesta igual
    expect(send).toHaveBeenCalledTimes(2);

    const again = renderHook(() => useScanQueue<string, string>(send, { persistKey: "scan:prueba" }));
    expect(again.result.current.rows.map((r) => [r.code, r.error])).toEqual([["4100003", UNCONFIRMED]]);
  });

  test("con requestJson/authFetch reales: el 401 recarga hacia el login y, al volver, la lista trae lo no confirmado", async () => {
    const realLocation = window.location;
    const realFetch = global.fetch;
    const replaced: string[] = [];
    delete (window as any).location;
    (window as any).location = { ...realLocation, pathname: "/planta", replace: (url: string) => { replaced.push(url); } };
    global.fetch = jest.fn(async () => ({ ok: false, status: 401, json: async () => ({ ok: false, error: "jwt expired" }) })) as unknown as typeof fetch;
    try {
      const req = (body: Record<string, string>) => requestJson("/v2/warehouse/receive", { method: "POST", body, token: "vencido" });
      const first = renderHook(() => useScanQueue<Record<string, string>, unknown>(req, { persistKey: "scan:prueba" }));
      await act(async () => {
        for (const code of ["4100001", "4100002"]) {
          first.result.current.setValue(code);
          first.result.current.enter((c: string) => ({ tracking: c }));
        }
      });
      await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
      expect(replaced).toEqual(["/"]);
      first.unmount();

      const again = renderHook(() => useScanQueue<Record<string, string>, unknown>(req, { persistKey: "scan:prueba" }));
      expect(again.result.current.rows.map((r) => [r.code, r.error])).toEqual([["4100002", UNCONFIRMED], ["4100001", UNCONFIRMED]]);
    } finally {
      (window as any).location = realLocation;
      global.fetch = realFetch;
    }
  });
});
