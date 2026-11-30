// Un aviso nuevo no se borra con el timer del anterior.
import { act, renderHook } from "@testing-library/react";
import { useFlash } from "./useFlash";

test("el segundo aviso dura sus segundos completos aunque el primero venciera antes", () => {
  jest.useFakeTimers();
  try {
    const { result } = renderHook(() => useFlash(6000));
    act(() => result.current[1]("Primero"));
    act(() => { jest.advanceTimersByTime(5000); });
    act(() => result.current[1]("Segundo"));
    act(() => { jest.advanceTimersByTime(2000); });
    expect(result.current[0]).toBe("Segundo");
    act(() => { jest.advanceTimersByTime(4000); });
    expect(result.current[0]).toBeNull();
  } finally { jest.useRealTimers(); }
});
