// Opt-in para que UNA pantalla ocupe todo el viewport dentro de AdminLayout
// (sin el padding ni el alto libre de las demás), sin tocar el layout de
// ninguna otra. AdminLayout provee el contexto; una pantalla que lo necesita
// llama a useFullBleedPage() una vez en su render.
import { createContext, useContext, useEffect } from "react";

const FullBleedContext = createContext<(on: boolean) => void>(() => {});

export const FullBleedProvider = FullBleedContext.Provider;

export function useFullBleedPage(): void {
  const setFullBleed = useContext(FullBleedContext);
  useEffect(() => {
    setFullBleed(true);
    return () => setFullBleed(false);
  }, [setFullBleed]);
}
