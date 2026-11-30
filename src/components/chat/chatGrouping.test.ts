import { buildChatItems, dateSeparatorLabel } from "./chatGrouping";
import type { Message } from "./chatTypes";

const AHORA = new Date("2026-11-24T15:00:00Z");

const msg = (id: number, over: Partial<Message> = {}): Message => ({
  id, kind: "text", body: `m${id}`, created_at: "2026-11-24T12:00:00Z",
  author: { id: 50, name: "Juan Pérez" }, mine: false, from_team: false, ...over,
});

test("dateSeparatorLabel: hoy, ayer y una fecha anterior", () => {
  expect(dateSeparatorLabel("2026-11-24T10:00:00Z", AHORA)).toBe("Hoy");
  expect(dateSeparatorLabel("2026-11-23T10:00:00Z", AHORA)).toBe("Ayer");
  expect(dateSeparatorLabel("2026-11-01T10:00:00Z", AHORA)).toBe("01/11/2026");
});

test("buildChatItems: separador al principio y uno nuevo al cambiar de día", () => {
  const items = buildChatItems([
    msg(1, { created_at: "2026-11-23T10:00:00Z" }),
    msg(2, { created_at: "2026-11-24T10:00:00Z" }),
  ], AHORA);
  expect(items.map((i) => i.type)).toEqual(["separator", "message", "separator", "message"]);
  expect(items[0]).toMatchObject({ type: "separator", label: "Ayer" });
  expect(items[2]).toMatchObject({ type: "separator", label: "Hoy" });
});

test("buildChatItems: agrupa mensajes consecutivos del mismo autor dentro de los 5 minutos", () => {
  const items = buildChatItems([
    msg(1, { created_at: "2026-11-24T10:00:00Z" }),
    msg(2, { created_at: "2026-11-24T10:02:00Z" }), // mismo autor, cerca -> agrupado
    msg(3, { created_at: "2026-11-24T10:20:00Z" }), // mismo autor, lejos -> no agrupado
  ], AHORA);
  const mensajes = items.filter((i) => i.type === "message") as any[];
  expect(mensajes.map((m) => m.grouped)).toEqual([false, true, false]);
});

test("buildChatItems: cambia de autor -> no se agrupa aunque esté cerca en el tiempo", () => {
  const items = buildChatItems([
    msg(1, { created_at: "2026-11-24T10:00:00Z", author: { id: 1, name: "Juan" } }),
    msg(2, { created_at: "2026-11-24T10:01:00Z", author: { id: 2, name: "Ana" } }),
  ], AHORA);
  const mensajes = items.filter((i) => i.type === "message") as any[];
  expect(mensajes.map((m) => m.grouped)).toEqual([false, false]);
});

test("buildChatItems: un mensaje propio nunca muestra autor; uno recibido sí, salvo que esté agrupado", () => {
  const items = buildChatItems([
    msg(1, { created_at: "2026-11-24T10:00:00Z", mine: false }),
    msg(2, { created_at: "2026-11-24T10:01:00Z", mine: false }), // agrupado -> sin autor
    msg(3, { created_at: "2026-11-24T10:02:00Z", mine: true, author: null }),
  ], AHORA);
  const mensajes = items.filter((i) => i.type === "message") as any[];
  expect(mensajes.map((m) => m.showAuthor)).toEqual([true, false, false]);
});

test("buildChatItems: un salto de día nunca queda agrupado, aunque el autor sea el mismo", () => {
  // Dos días de diferencia bien holgados: no depende de la zona horaria con
  // la que corra el test (a diferencia de comparar justo en la medianoche).
  const items = buildChatItems([
    msg(1, { created_at: "2026-11-22T12:00:00Z" }),
    msg(2, { created_at: "2026-11-24T12:00:00Z" }),
  ], AHORA);
  const mensajes = items.filter((i) => i.type === "message") as any[];
  expect(mensajes.map((m) => m.grouped)).toEqual([false, false]);
});
