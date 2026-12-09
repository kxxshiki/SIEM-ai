import { createContext, useContext, useEffect, useRef } from "react";

export type RefreshTask = () => boolean | void | Promise<boolean | void>;
export const PageRefreshContext = createContext<((task: RefreshTask) => () => void) | null>(null);

export function usePageRefresh(task: RefreshTask, enabled = true) {
  const register = useContext(PageRefreshContext);
  const latest = useRef(task);
  latest.current = task;
  useEffect(() => {
    if (enabled) return register?.(() => latest.current());
  }, [enabled, register]);
}
