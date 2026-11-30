// Aviso de un día pasado: historial completo, nada o una mezcla.
import { historyNote } from "./useTowerDay";

const quality = (stateFromHistory: number, shipmentsRead: number) =>
  ({ stateFromHistory, shipmentsRead }) as Parameters<typeof historyNote>[0];

test("dice si los estados vienen del historial, de ahora o mezclados", () => {
  expect(historyNote(quality(0, 5))).toMatch(/^No hay historial/);
  expect(historyNote(quality(5, 5))).toMatch(/^Estados al cierre/);
  expect(historyNote(quality(3, 5))).toBe(
    "3 de 5 envíos con el estado al cierre de ese día; el resto, con el estado de ahora.",
  );
});
