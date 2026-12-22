import { useState } from "react";

export function useSessionSelection<T extends string>(
  key: string,
  initial: T,
  choices?: readonly T[],
) {
  const name = "grm.view." + key;
  const [selected, setSelected] = useState<T>(() => {
    try {
      const saved = sessionStorage.getItem(name) as T | null;
      if (saved !== null && (!choices || choices.includes(saved))) return saved;
    } catch {
      // Storage can be disabled by the browser.
    }
    return initial;
  });

  function select(value: T) {
    setSelected(value);
    try {
      sessionStorage.setItem(name, value);
    } catch {
      // The selection still works until the page is reloaded.
    }
  }

  return [selected, select] as const;
}
