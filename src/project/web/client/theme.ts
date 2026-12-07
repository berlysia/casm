import { useEffect, useState } from "react";

type ThemeMode = "auto" | "light" | "dark";
export type { ThemeMode };

const storageKey = "casm.theme";

function storedTheme(): ThemeMode {
  try {
    const stored = localStorage.getItem(storageKey);
    if (stored === "light" || stored === "dark") return stored;
  } catch {
    // Storage is optional. The current document still supports manual selection.
  }
  return "auto";
}

function applyTheme(mode: ThemeMode) {
  document.documentElement.dataset.theme = mode;
}

export function initTheme() {
  applyTheme(storedTheme());
}

export function useTheme() {
  const [mode, setMode] = useState<ThemeMode>(() => {
    const current = document.documentElement.dataset.theme;
    return current === "light" || current === "dark" ? current : "auto";
  });

  useEffect(() => {
    const sync = (event: StorageEvent) => {
      if (event.key !== storageKey && event.key !== null) return;
      const next = storedTheme();
      applyTheme(next);
      setMode(next);
    };
    window.addEventListener("storage", sync);
    return () => window.removeEventListener("storage", sync);
  }, []);

  function select(next: ThemeMode) {
    applyTheme(next);
    setMode(next);
    try {
      if (next === "auto") localStorage.removeItem(storageKey);
      else localStorage.setItem(storageKey, next);
    } catch {
      // Keep the selection for this document.
    }
  }
  return [mode, select] as const;
}
