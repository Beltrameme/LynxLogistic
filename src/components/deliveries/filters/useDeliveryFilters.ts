// Estado de los filtros de Lista de envíos: lo que se ve en el panel
// (borrador), lo que está aplicado y la URL.
//
//   · Selectores, multiselect, Asignado y chips se aplican al instante.
//   · Textos y fechas, con debounce (FILTER_DEBOUNCE_MS): no se aplica por
//     cada tecla. Un input de fecha emite un valor por dígito del año
//     (0002 → 0020 → 0202 → 2026), así que sin debounce pediría al backend
//     varias veces; las respuestas viejas igual se descartan en la página
//     (loadRequestRef).
//   · Un rango inválido o incompleto no se aplica solo: se avisa (notice) y
//     se conservan las fechas aplicadas; el resto de los filtros sí se aplica.
//   · Lo aplicado se escribe en la URL (replace, sin recargar ni llenar el
//     historial) y al entrar se lee de ahí: F5 o un link copiado reproducen
//     la consulta. La URL se escribe desde el estado y solo se lee al
//     montar, así que no hay ida y vuelta entre los dos.

import { useCallback, useEffect, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { checkDateRange, getArgentinaDateKey } from "../deliveryDates";
import { DeliveryFilters, emptyFilters, FilterChip, sameFilters } from "./deliveryFilters";
import { filtersFromParams, filtersToParams } from "./filtersUrl";
import type { FilterNotice } from "./DeliveryFiltersPanel";

export const FILTER_DEBOUNCE_MS = 400;

export type UpdateMode = "now" | "debounced";

export function useDeliveryFilters(debounceMs: number = FILTER_DEBOUNCE_MS) {
  const [searchParams, setSearchParams] = useSearchParams();
  const [initial] = useState(() => filtersFromParams(searchParams));

  const [draft, setDraft] = useState<DeliveryFilters>(initial);
  const [applied, setApplied] = useState<DeliveryFilters>(initial);
  const [notice, setNotice] = useState<FilterNotice>(null);
  const [pending, setPending] = useState(false);

  const draftRef = useRef(draft);
  const appliedRef = useRef(applied);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const cancelTimer = useCallback(() => {
    if (timerRef.current !== null) clearTimeout(timerRef.current);
    timerRef.current = null;
    setPending(false);
  }, []);

  const setAppliedIfChanged = useCallback((next: DeliveryFilters) => {
    if (sameFilters(appliedRef.current, next)) return;
    appliedRef.current = next;
    setApplied(next);
  }, []);

  // Aplica un borrador. Con fechas válidas se aplica entero; si no, se aplica
  // todo menos el rango (que queda el último válido) y se avisa.
  const commit = useCallback(
    (next: DeliveryFilters) => {
      cancelTimer();
      const check = checkDateRange(next.dateFrom, next.dateTo);
      if (check.kind === "ok") {
        setNotice(null);
        setAppliedIfChanged(next);
      } else {
        setNotice({ kind: check.kind, message: check.message });
        setAppliedIfChanged({ ...next, dateFrom: appliedRef.current.dateFrom, dateTo: appliedRef.current.dateTo });
      }
    },
    [cancelTimer, setAppliedIfChanged],
  );

  const update = useCallback(
    (next: DeliveryFilters, mode: UpdateMode = "now") => {
      draftRef.current = next;
      setDraft(next);
      if (mode === "now") {
        commit(next);
        return;
      }
      if (timerRef.current !== null) clearTimeout(timerRef.current);
      setPending(true);
      timerRef.current = setTimeout(() => commit(draftRef.current), debounceMs);
    },
    [commit, debounceMs],
  );

  // Enter en un texto: aplica ya, sin esperar el debounce.
  const flush = useCallback(() => {
    if (timerRef.current !== null) commit(draftRef.current);
  }, [commit]);

  // Quitar un chip: saca solo ese filtro (del borrador, que puede tener otros
  // cambios en curso) y aplica al instante.
  const removeChip = useCallback((chip: FilterChip) => update(chip.clear(draftRef.current), "now"), [update]);

  const today = useCallback(() => {
    const day = getArgentinaDateKey();
    update({ ...draftRef.current, dateFrom: day, dateTo: day }, "now");
  }, [update]);

  // «Limpiar filtros»: todo por defecto, con el rango en Hoy.
  const reset = useCallback(() => update(emptyFilters(), "now"), [update]);

  // «Consultar igual»: el usuario confirma un rango incompleto.
  const confirmNotice = useCallback(() => {
    cancelTimer();
    setNotice(null);
    setAppliedIfChanged(draftRef.current);
  }, [cancelTimer, setAppliedIfChanged]);

  // «Cancelar» / «Entendido»: las fechas del panel vuelven a las aplicadas.
  const dismissNotice = useCallback(() => {
    setNotice(null);
    const next = { ...draftRef.current, dateFrom: appliedRef.current.dateFrom, dateTo: appliedRef.current.dateTo };
    draftRef.current = next;
    setDraft(next);
  }, []);

  // Estado → URL (solo si cambió, con replace).
  useEffect(() => {
    const next = filtersToParams(applied).toString();
    if (next !== searchParams.toString()) setSearchParams(new URLSearchParams(next), { replace: true });
  }, [applied, searchParams, setSearchParams]);

  useEffect(() => () => {
    if (timerRef.current !== null) clearTimeout(timerRef.current);
  }, []);

  return { draft, applied, notice, pending, update, flush, removeChip, today, reset, confirmNotice, dismissNotice };
}
