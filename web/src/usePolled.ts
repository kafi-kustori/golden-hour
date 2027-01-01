import { useEffect, useRef, useState } from 'react';

export interface PolledState<T> {
  data: T | null;
  error: string | null;
  loading: boolean;
  reload: () => void;
  /** Loads again in the background and keeps what is on screen. */
  refresh: () => Promise<void>;
}

/**
 * Loads data for the given dependencies and optionally re-fetches in the background.
 * Background refreshes keep the previous data on screen (no flicker); a failed refresh
 * keeps the last good data and reports the error. Out-of-order responses are ignored.
 */
export function usePolled<T>(loader: () => Promise<T>, deps: readonly unknown[], pollMs = 0): PolledState<T> {
  const [state, setState] = useState<{ data: T | null; error: string | null; loading: boolean }>({
    data: null,
    error: null,
    loading: true,
  });
  const [version, setVersion] = useState(0);
  const loaderRef = useRef(loader);
  loaderRef.current = loader;
  const refreshRef = useRef<() => Promise<void>>(async () => {});

  useEffect(() => {
    let cancelled = false;
    let seq = 0;
    setState({ data: null, error: null, loading: true });

    const run = async (background: boolean) => {
      const mine = ++seq;
      if (!background) setState((prev) => ({ ...prev, loading: prev.data === null, error: null }));
      try {
        const data = await loaderRef.current();
        if (cancelled || mine !== seq) return;
        setState({ data, error: null, loading: false });
      } catch (error) {
        if (cancelled || mine !== seq) return;
        const message = error instanceof Error ? error.message : 'Could not load data.';
        setState((prev) => ({ data: prev.data, error: message, loading: false }));
      }
    };

    refreshRef.current = () => run(true);
    void run(false);
    const id = pollMs > 0 ? window.setInterval(() => void run(true), pollMs) : undefined;
    return () => {
      cancelled = true;
      if (id !== undefined) window.clearInterval(id);
    };
  }, [...deps, version, pollMs]);

  return { ...state, reload: () => setVersion((v) => v + 1), refresh: () => refreshRef.current() };
}
