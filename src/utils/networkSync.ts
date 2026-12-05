export interface CentralSyncState {
  status: 'online' | 'saving' | 'synced' | 'offline' | 'error';
  pendingWrites: number;
  lastSyncedAt: string | null;
  lastError: string | null;
  lastErrorCode?: string | null;
  skippedRedundantWrites: number;
}

const networkState: CentralSyncState = {
  status: typeof navigator !== 'undefined' && !navigator.onLine ? 'offline' : 'online',
  pendingWrites: 0,
  lastSyncedAt: null,
  lastError: null,
  lastErrorCode: null,
  skippedRedundantWrites: 0,
};

const listeners = new Set<(state: CentralSyncState) => void>();

function emitNetworkState(patch: Partial<CentralSyncState>) {
  Object.assign(networkState, patch);
  const snapshot = { ...networkState };
  listeners.forEach((cb) => {
    try {
      cb(snapshot);
    } catch {
      // ignore listener error
    }
  });
}

if (typeof window !== 'undefined') {
  window.addEventListener('online', () =>
    emitNetworkState({ status: 'online', lastError: null, lastErrorCode: null })
  );
  window.addEventListener('offline', () => emitNetworkState({ status: 'offline' }));
}

export function notifyServerSyncSuccess() {
  emitNetworkState({
    status: 'synced',
    lastSyncedAt: new Date().toISOString(),
    lastError: null,
  });
}

export function subscribeToCentralSyncState(
  callback: (state: CentralSyncState) => void
): () => void {
  listeners.add(callback);
  callback({ ...networkState });
  return () => {
    listeners.delete(callback);
  };
}
