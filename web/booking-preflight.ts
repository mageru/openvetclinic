import { useEffect, useState } from 'react';
import { api, errorText } from './api.js';

export function useBookingPreflight<T>(path: string, request?: string) {
  const [result, setResult] = useState<{ request: string; data?: T; error?: string }>();
  useEffect(() => {
    setResult(undefined);
    if (!request) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      api<T>(path, 'POST', JSON.parse(request), { signal: controller.signal, passive: true })
        .then(data => { if (!controller.signal.aborted) setResult({ request, data }); })
        .catch(error => { if (!controller.signal.aborted) setResult({ request, error: errorText(error) }); });
    }, 250);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [path, request]);
  const current = request && result?.request === request ? result : undefined;
  return { data: current?.data, error: current?.error, pending: Boolean(request && !current) };
}
