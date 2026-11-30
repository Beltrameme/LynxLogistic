// Aplicación automática: al instante para selectores, con debounce para
// textos y fechas, rangos inválidos o incompletos sin aplicar, y la URL.
import { act, renderHook } from "@testing-library/react";
import { FILTER_DEBOUNCE_MS, useDeliveryFilters } from "./useDeliveryFilters";
import { getArgentinaDateKey } from "../deliveryDates";

// react-router-dom v7 no resuelve bajo este jest: useSearchParams sobre jsdom.
jest.mock("react-router-dom", () => {
  const R = require("react");
  return {
    useSearchParams: () => {
      const [p, setP] = R.useState(() => new URLSearchParams((globalThis as any).location.search));
      const set = (next: any) => setP(() => {
        const n = new URLSearchParams(next);
        const q = n.toString();
        (globalThis as any).history.replaceState({}, "", q ? `?${q}` : (globalThis as any).location.pathname);
        return n;
      });
      return [p, set];
    },
  };
}, { virtual: true });

beforeEach(() => {
  window.history.replaceState({}, "", "/admin/envios");
  jest.useFakeTimers();
});
afterEach(() => jest.useRealTimers());

const setup = () => renderHook(() => useDeliveryFilters());

test("selectores: se aplican al instante", () => {
  const { result } = setup();
  act(() => result.current.update({ ...result.current.draft, storeIds: ["2"] }, "now"));
  expect(result.current.applied.storeIds).toEqual(["2"]);
  expect(window.location.search).toBe("?tienda=2");
});

test("textos: debounce, una sola aplicación con el último valor", () => {
  const { result } = setup();
  const typeSearch = (v: string) => act(() => result.current.update({ ...result.current.draft, search: v }, "debounced"));
  typeSearch("a");
  typeSearch("ab");
  act(() => jest.advanceTimersByTime(FILTER_DEBOUNCE_MS - 50));
  typeSearch("abc");
  expect(result.current.pending).toBe(true);
  act(() => jest.advanceTimersByTime(FILTER_DEBOUNCE_MS - 1));
  expect(result.current.applied.search).toBe("");
  expect(result.current.draft.search).toBe("abc");
  act(() => jest.advanceTimersByTime(1));
  expect(result.current.applied.search).toBe("abc");
  expect(result.current.pending).toBe(false);
});

test("un selector durante un debounce aplica también el texto pendiente", () => {
  const { result } = setup();
  act(() => result.current.update({ ...result.current.draft, search: "xyz" }, "debounced"));
  act(() => result.current.update({ ...result.current.draft, turbo: "yes" }, "now"));
  expect(result.current.applied).toMatchObject({ search: "xyz", turbo: "yes" });
  expect(result.current.pending).toBe(false);
});

test("Enter (flush) aplica sin esperar", () => {
  const { result } = setup();
  act(() => result.current.update({ ...result.current.draft, localidad: "CABA" }, "debounced"));
  act(() => result.current.flush());
  expect(result.current.applied.localidad).toBe("CABA");
});

test("fechas: el año tipeado dígito a dígito se aplica una sola vez", () => {
  const { result } = setup();
  const applied: string[] = [];
  for (const v of ["0002-11-01", "0020-11-01", "0202-11-01", "2026-11-01"]) {
    act(() => result.current.update({ ...result.current.draft, dateFrom: v }, "debounced"));
    applied.push(result.current.applied.dateFrom);
  }
  act(() => jest.advanceTimersByTime(FILTER_DEBOUNCE_MS));
  expect(new Set(applied).size).toBe(1); // nada se aplicó mientras se tipeaba
  expect(result.current.applied.dateFrom).toBe("2026-11-01");
});

test("rango inválido: no se aplica, avisa y el resto de los filtros sí", () => {
  const { result } = setup();
  const today = getArgentinaDateKey();
  act(() => result.current.update({ ...result.current.draft, dateFrom: "2999-01-01", storeIds: ["1"] }, "now"));
  expect(result.current.notice?.kind).toBe("invalid");
  expect(result.current.applied.dateFrom).toBe(today);
  expect(result.current.applied.storeIds).toEqual(["1"]);
  // Cancelar devuelve el panel a las fechas aplicadas.
  act(() => result.current.dismissNotice());
  expect(result.current.draft.dateFrom).toBe(today);
  expect(result.current.notice).toBeNull();
});

test("rango incompleto: se avisa y solo se consulta si se confirma", () => {
  const { result } = setup();
  act(() => result.current.update({ ...result.current.draft, dateFrom: "" }, "debounced"));
  act(() => jest.advanceTimersByTime(FILTER_DEBOUNCE_MS));
  expect(result.current.notice?.kind).toBe("confirm");
  expect(result.current.applied.dateFrom).toBe(getArgentinaDateKey());
  act(() => result.current.confirmNotice());
  expect(result.current.applied.dateFrom).toBe("");
  expect(window.location.search).toContain("desde=");
});

test("quitar un chip deja los demás filtros y lo pendiente", () => {
  const { result } = setup();
  act(() => result.current.update({ ...result.current.draft, storeIds: ["1"], turbo: "yes" }, "now"));
  act(() => result.current.removeChip({ key: "turbo", label: "Turbo: Sí", clear: (x) => ({ ...x, turbo: "" }) }));
  expect(result.current.applied).toMatchObject({ storeIds: ["1"], turbo: "" });
});

test("se inicializa desde la URL (F5) y Limpiar vuelve a Hoy", () => {
  window.history.replaceState({}, "", "/admin/envios?tf=colecta&tienda=3&tienda=4&q=hola");
  const { result } = setup();
  expect(result.current.applied).toMatchObject({ dateType: "colecta", storeIds: ["3", "4"], search: "hola" });
  expect(result.current.draft).toEqual(result.current.applied);
  act(() => result.current.reset());
  expect(result.current.applied.dateFrom).toBe(getArgentinaDateKey());
  expect(window.location.search).toBe("");
});
