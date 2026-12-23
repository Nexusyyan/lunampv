import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import type { ResolvedTheme, ThemePreference } from "../types/ipc";

function getSystemTheme(): ResolvedTheme {
  if (typeof window !== "undefined" && window.matchMedia) {
    return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  }
  return "dark";
}

function getQueryTheme(): ThemePreference | null {
  if (typeof window === "undefined") return null;
  const params = new URLSearchParams(window.location.search);
  const raw = params.get("theme");
  if (raw === "light" || raw === "dark" || raw === "system") {
    return raw;
  }
  return null;
}

export function applyRootTheme(theme: ResolvedTheme, isCinema: boolean): void {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  root.dataset.theme = theme;
  root.classList.toggle("dark", theme === "dark");
  root.style.colorScheme = theme;
  if (isCinema) {
    root.dataset.stage = "cinema";
    root.style.backgroundColor = "transparent";
  } else {
    delete root.dataset.stage;
    const view = root.dataset.view ?? "main";
    const isTauri = "__TAURI_INTERNALS__" in window;
    if (view === "tray" && isTauri) {
      root.style.backgroundColor = "transparent";
    } else {
      root.style.backgroundColor = theme === "dark" ? "#0c1018" : "#f4f6fa";
    }
  }
}

interface ThemeContextValue {
  preference: ThemePreference;
  resolved: ResolvedTheme;
  setPreference: (next: ThemePreference) => void;
  toggleTheme: () => void;
}

const ThemeContext = createContext<ThemeContextValue | null>(null);

interface ThemeProviderProps {
  initialPreference?: ThemePreference;
  nativeOsTheme?: ResolvedTheme | null;
  isCinema?: boolean;
  onPreferenceChange?: (next: ThemePreference) => void;
  children: ReactNode;
}

export function ThemeProvider({
  initialPreference = "system",
  nativeOsTheme = null,
  isCinema = false,
  onPreferenceChange,
  children,
}: ThemeProviderProps) {
  const [preference, setPreferenceState] = useState<ThemePreference>(() => {
    return getQueryTheme() ?? initialPreference;
  });
  const [systemTheme, setSystemTheme] = useState<ResolvedTheme>(
    () => nativeOsTheme ?? getSystemTheme()
  );

  useEffect(() => {
    if (getQueryTheme() !== null) return;
    setPreferenceState(initialPreference);
  }, [initialPreference]);

  useEffect(() => {
    if (nativeOsTheme === "light" || nativeOsTheme === "dark") {
      setSystemTheme(nativeOsTheme);
    }
  }, [nativeOsTheme]);

  useEffect(() => {
    if (typeof window === "undefined" || !window.matchMedia) return;
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const handleChange = (event: MediaQueryListEvent) => {
      // Only use WebView matchMedia when no authoritative native OS theme is supplied.
      if (nativeOsTheme === null) {
        setSystemTheme(event.matches ? "dark" : "light");
      }
    };
    mq.addEventListener("change", handleChange);
    return () => mq.removeEventListener("change", handleChange);
  }, [nativeOsTheme]);

  const resolved: ResolvedTheme = preference === "system" ? systemTheme : preference;

  useEffect(() => {
    applyRootTheme(resolved, isCinema);
    try {
      window.localStorage.setItem("lunampv.theme", preference);
    } catch {
      // Ignore storage access errors in restricted environments
    }
  }, [resolved, preference, isCinema]);

  const setPreference = useCallback(
    (next: ThemePreference) => {
      setPreferenceState(next);
      onPreferenceChange?.(next);
    },
    [onPreferenceChange]
  );

  const toggleTheme = useCallback(() => {
    const next: ResolvedTheme = resolved === "dark" ? "light" : "dark";
    setPreference(next);
  }, [resolved, setPreference]);

  const value = useMemo<ThemeContextValue>(
    () => ({ preference, resolved, setPreference, toggleTheme }),
    [preference, resolved, setPreference, toggleTheme]
  );

  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
}

export function useTheme(): ThemeContextValue {
  const ctx = useContext(ThemeContext);
  if (!ctx) {
    throw new Error("useTheme must be used inside ThemeProvider");
  }
  return ctx;
}
