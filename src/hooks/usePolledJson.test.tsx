// La respuesta que llega tarde de un pedido viejo no pisa la del nuevo.
import { act, renderHook, waitFor } from "@testing-library/react";
import { usePolledJson } from "./usePolledJson";
import { authFetch } from "../lib/authFetch";

jest.mock("../lib/authFetch", () => ({ authFetch: jest.fn() }));
const mockAuthFetch = authFetch as jest.MockedFunction<typeof authFetch>;

const respuesta = (body: any) => ({ ok: true, status: 200, json: async () => body }) as any;

// Deja correr las promesas pendientes (authFetch → json → setState).
const flush = () => act(async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); });

beforeEach(() => mockAuthFetch.mockReset());

test("cambiar lo que se pide descarta la respuesta del pedido anterior aunque llegue después", async () => {
  const pendientes: Record<string, (r: any) => void> = {};
  mockAuthFetch.mockImplementation((path: string) => new Promise((r) => { pendientes[path] = r; }));
  const { result, rerender } = renderHook(({ path }) => usePolledJson(path, 10_000, "tok", (j) => j.drivers), { initialProps: { path: "/todos" } });
  rerender({ path: "/activos" });
  await act(async () => { pendientes["/activos"](respuesta({ ok: true, drivers: ["activo"] })); });
  await waitFor(() => expect(result.current.data).toEqual(["activo"]));
  // La del pedido viejo (sin filtro) llega última: no cambia nada.
  await act(async () => { pendientes["/todos"](respuesta({ ok: true, drivers: ["todos"] })); });
  expect(result.current.data).toEqual(["activo"]);
});

test("refresca cada intervalo y un error queda a la vista hasta la próxima respuesta", async () => {
  jest.useFakeTimers();
  try {
    let vuelta = 0;
    mockAuthFetch.mockImplementation(async () => (++vuelta === 2 ? ({ ok: false, status: 500, json: async () => ({ ok: false, error: "Caído" }) } as any) : respuesta({ ok: true, n: vuelta })));
    const { result } = renderHook(() => usePolledJson("/x", 1000, "tok", (j) => j.n));
    await flush();
    expect(result.current.data).toBe(1);
    await act(async () => { jest.advanceTimersByTime(1000); });
    await flush();
    expect(result.current.error).toBe("Caído");
    expect(result.current.data).toBe(1);
    await act(async () => { jest.advanceTimersByTime(1000); });
    await flush();
    expect(result.current.data).toBe(3);
    expect(result.current.error).toBeNull();
    expect(mockAuthFetch).toHaveBeenCalledTimes(3);
  } finally { jest.useRealTimers(); }
});

test("con un pedido en vuelo, el refresco periódico no apila otro", async () => {
  jest.useFakeTimers();
  try {
    mockAuthFetch.mockImplementation(() => new Promise(() => {}));
    renderHook(() => usePolledJson("/lento", 1000, "tok", (j) => j));
    await act(async () => { jest.advanceTimersByTime(3500); });
    expect(mockAuthFetch).toHaveBeenCalledTimes(1);
  } finally { jest.useRealTimers(); }
});

// B13: una capa apagada (o sin permiso) no tiene por qué pedir nada.
test("con path null queda en pausa: no pide, y al volver a tener path pide en el momento", async () => {
  jest.useFakeTimers();
  try {
    mockAuthFetch.mockImplementation(async () => respuesta({ ok: true, n: 1 }));
    const { result, rerender } = renderHook(({ path }: { path: string | null }) => usePolledJson(path, 1000, "tok", (j) => j.n), { initialProps: { path: null as string | null } });
    await act(async () => { jest.advanceTimersByTime(3500); });
    expect(mockAuthFetch).not.toHaveBeenCalled();
    act(() => result.current.reload());
    expect(mockAuthFetch).not.toHaveBeenCalled();
    rerender({ path: "/x" });
    await flush();
    expect(mockAuthFetch).toHaveBeenCalledTimes(1);
    expect(result.current.data).toBe(1);
    rerender({ path: null });
    await act(async () => { jest.advanceTimersByTime(3500); });
    expect(mockAuthFetch).toHaveBeenCalledTimes(1);
    expect(result.current.data).toBe(1);
  } finally { jest.useRealTimers(); }
});
