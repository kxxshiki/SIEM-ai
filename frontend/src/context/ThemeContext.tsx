import { createContext, useContext, useMemo, type ReactNode } from "react";

type Theme = "dark";

interface ThemeContextValue {
  theme: Theme;
}

const ThemeContext = createContext<ThemeContextValue | undefined>(undefined);

export function ThemeProvider({ children }: { children: ReactNode }) {
  document.documentElement.classList.add("dark");
  document.documentElement.style.colorScheme = "dark";
  try {
    localStorage.removeItem("siem-theme");
  } catch {
    /* storage may be unavailable */
  }
  const value = useMemo(() => ({ theme: "dark" as const }), []);
  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
}

export function useTheme(): ThemeContextValue {
  const ctx = useContext(ThemeContext);
  if (!ctx) throw new Error("useTheme must be used inside <ThemeProvider>");
  return ctx;
}
