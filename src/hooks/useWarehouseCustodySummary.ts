import { useEffect, useState } from 'react';
import { loadWarehouseCustodySummary, type WarehouseCustodySummary } from '@/lib/warehouseCustodySummary';

export interface CustodySummaryState {
  value: WarehouseCustodySummary | null;
  loading: boolean;
  error: string | null;
  retry: () => void;
}

export function useWarehouseCustodySummary(projectId: string, version: number | null | undefined, enabled: boolean): CustodySummaryState {
  const [retryTick, setRetryTick] = useState(0);
  const key = `${projectId}:${version}:${retryTick}`;
  const [state, setState] = useState<{ key: string; value: WarehouseCustodySummary | null; error: string | null }>({ key: '', value: null, error: null });
  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    void loadWarehouseCustodySummary(projectId).then(value => {
      if (!cancelled) setState({ key, value, error: null });
    }).catch(error => {
      if (!cancelled) setState({ key, value: null, error: error instanceof Error ? error.message : 'Não foi possível conferir as cautelas.' });
    });
    return () => { cancelled = true; };
  }, [enabled, key, projectId]);
  return { value: enabled && state.key === key ? state.value : null,
    loading: enabled && state.key !== key, error: enabled && state.key === key ? state.error : null,
    retry: () => setRetryTick(tick => tick + 1) };
}
