// «Link de vinculación» de una cuenta de Mercado Libre (Tiendas → tienda →
// cuenta): el chequeo que espera a que el cliente acepte solo pregunta por la
// vinculación. Antes, en cada vuelta (cada 3 segundos, 30 veces) recargaba
// también el listado completo de Tiendas, que aparecía y desaparecía; seguía
// corriendo al cerrar la ventana y se apilaba con el link siguiente.
import React from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { AccountDetailModal } from "./Stores";
import { authFetch } from "../lib/authFetch";

// El modal pregunta por el permiso de credenciales (tanda 6): se lo da quien administra tiendas.
jest.mock("../context/AuthContext", () => ({ useAuth: () => ({ token: "tok", permissions: ["tiendas.gestionar", "tiendas.credenciales"] }) }));
jest.mock("../lib/authFetch", () => ({
  authFetch: jest.fn(),
}));

const mockAuthFetch = authFetch as jest.MockedFunction<typeof authFetch>;

const CUENTA = { id: 7, provider: "Mercadolibre", display_name: "Pendiente", __hasOAuthToken: false, __tokenMlUserId: null };

let vinculada = false;
let calls: string[] = [];
function serve() {
  calls = [];
  mockAuthFetch.mockImplementation(async (path: string) => {
    calls.push(path);
    let payload: any = { ok: true };
    if (path === "/auth/mercadolibre/link") payload = { ok: true, url: "https://auth.mercadolibre.com.ar/authorization?state=x" };
    else if (path === "/v2/tokens/7") payload = { ok: true, tokens: vinculada ? { id: 1, account_id: 7, user_id: 99, linked: true } : undefined };
    return { ok: true, status: 200, json: async () => payload } as any;
  });
}
const chequeos = () => calls.filter((c) => c === "/v2/tokens/7").length;

async function flush() {
  await act(async () => {
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
  });
}
// De a un segundo, dejando que cada consulta termine antes de la siguiente
// vuelta (como en el navegador).
async function pasan(ms: number) {
  for (let t = 0; t < ms; t += 1000) {
    await act(async () => {
      jest.advanceTimersByTime(Math.min(1000, ms - t));
    });
    await flush();
  }
}

function montar() {
  const props = { onClose: jest.fn(), onUpdated: jest.fn(), onLinked: jest.fn() };
  const r = render(<AccountDetailModal storeId={3} account={CUENTA as any} token="tok" {...props} />);
  return { ...props, ...r };
}
async function pedirLink() {
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Link de vinculación" }));
  });
  await flush();
}

describe("Tiendas — Link de vinculación de Mercado Libre", () => {
  beforeEach(() => {
    jest.useFakeTimers();
    mockAuthFetch.mockReset();
    vinculada = false;
    serve();
    Object.assign(navigator, { clipboard: { writeText: jest.fn().mockResolvedValue(undefined) } });
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  test("mientras espera al cliente solo pregunta por la vinculación: no recarga cuentas ni listado", async () => {
    const { onUpdated, onLinked } = montar();
    await pedirLink();
    await pasan(9000);
    expect(chequeos()).toBe(3);
    expect(onUpdated).not.toHaveBeenCalled();
    expect(onLinked).not.toHaveBeenCalled();
  });

  test("cuando el cliente acepta refresca una sola vez las cuentas, cierra y deja de preguntar", async () => {
    const { onUpdated, onLinked, onClose } = montar();
    await pedirLink();
    await pasan(3000);
    vinculada = true;
    await pasan(3000);
    expect(screen.getByText("Cuenta de Mercado Libre vinculada correctamente.")).toBeInTheDocument();
    await pasan(900);
    expect(onLinked).toHaveBeenCalledTimes(1);
    expect(onUpdated).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledTimes(1);
    const antes = chequeos();
    await pasan(30000);
    expect(chequeos()).toBe(antes);
  });

  test("cerrar la ventana corta el chequeo", async () => {
    const { unmount } = montar();
    await pedirLink();
    await pasan(3000);
    unmount();
    await pasan(30000);
    expect(chequeos()).toBe(1);
  });

  test("pedir otro link no suma un segundo chequeo", async () => {
    montar();
    await pedirLink();
    await pedirLink();
    await pasan(9000);
    expect(chequeos()).toBe(3);
  });

  test("a los 30 intentos sin respuesta deja de preguntar y avisa", async () => {
    montar();
    await pedirLink();
    await pasan(30 * 3000);
    expect(chequeos()).toBe(30);
    expect(screen.getByText(/Si el cliente ya aceptó, cerrá y volvé a abrir la cuenta/)).toBeInTheDocument();
    await pasan(9000);
    expect(chequeos()).toBe(30);
  });
});
