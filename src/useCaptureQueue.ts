import NetInfo from '@react-native-community/netinfo';
import { useCallback, useEffect, useRef, useState } from 'react';
import { AppState } from 'react-native';

import { captureMockVoiceNote, capturePhoto, recoverPendingPhoto, type CaptureOutcome } from './capture';
import { removeOrphanFiles } from './files';
import { openCaptureStore } from './store';
import {
  manualRetry,
  nextDueAt,
  recoverStuckSyncing,
  syncSweep,
  type Capture,
  type CaptureStore,
} from './syncEngine';
import { uploadCapture } from './uploader';

// All the wiring between SQLite, the sync engine, connectivity and React.
// The rule throughout: React state is only ever set from store.all().

export interface CaptureQueue {
  captures: Capture[];
  /** false until the database is open and launch recovery has run */
  ready: boolean;
  initError: string | null;
  /** null until NetInfo has reported once */
  online: boolean | null;
  sweeping: boolean;
  capturing: boolean;
  notice: string | null;
  dismissNotice: () => void;
  takePhoto: () => void;
  addMockVoiceNote: () => void;
  retry: (id: string) => void;
  syncNow: () => void;
  retryInit: () => void;
}

function describe(e: unknown): string {
  return e instanceof Error && e.message ? e.message : 'unknown error';
}

export function useCaptureQueue(): CaptureQueue {
  const [captures, setCaptures] = useState<Capture[]>([]);
  const [ready, setReady] = useState(false);
  const [initError, setInitError] = useState<string | null>(null);
  const [online, setOnline] = useState<boolean | null>(null);
  const [sweeping, setSweeping] = useState(false);
  const [capturing, setCapturing] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [initAttempt, setInitAttempt] = useState(0);

  const storeRef = useRef<CaptureStore | null>(null);
  const onlineRef = useRef<boolean | null>(null);
  const sweepingRef = useRef(false);
  const sweepAgainRef = useRef(false);
  const capturingRef = useRef(false);
  const refreshSeqRef = useRef(0);
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // sweep() and refresh() call each other (refresh schedules the retry timer,
  // the timer sweeps, the sweep refreshes). The ref breaks the cycle.
  const sweepRef = useRef<() => Promise<void>>(async () => {});

  /** Re-read everything from SQLite into React state and re-arm the retry timer. */
  const refresh = useCallback(async (): Promise<Capture[]> => {
    const store = storeRef.current;
    if (!store) return [];
    const seq = ++refreshSeqRef.current;
    const rows = await store.all();
    if (seq !== refreshSeqRef.current) return rows; // a newer read is already on its way

    setCaptures(rows);

    if (retryTimerRef.current) clearTimeout(retryTimerRef.current);
    retryTimerRef.current = null;
    const due = nextDueAt(rows);
    if (due !== null) {
      retryTimerRef.current = setTimeout(() => void sweepRef.current(), Math.max(0, due - Date.now()) + 50);
    }
    return rows;
  }, []);

  const sweep = useCallback(async (): Promise<void> => {
    const store = storeRef.current;
    if (!store) return;
    // Read through a function: connectivity can change while a sweep is awaiting.
    const isOffline = (): boolean => onlineRef.current === false;
    // Known offline: don't burn attempts on requests that can't succeed. Items
    // stay "pending" and the NetInfo listener sweeps when the connection is back.
    if (isOffline()) return;
    // One sweep at a time. If something asks for another while one is running
    // (new capture, manual retry), remember it and go round again afterwards.
    if (sweepingRef.current) {
      sweepAgainRef.current = true;
      return;
    }

    sweepingRef.current = true;
    setSweeping(true);
    // Same store, but every write also refreshes the UI, so "syncing" shows up
    // while the upload is in flight and not only once the sweep is over.
    const observed: CaptureStore = {
      all: () => store.all(),
      put: async (c) => {
        await store.put(c);
        void refresh().catch(() => {});
      },
    };
    try {
      do {
        sweepAgainRef.current = false;
        await syncSweep(observed, uploadCapture, Date.now);
      } while (sweepAgainRef.current && !isOffline());
    } catch (e) {
      // Only a local database failure gets here; upload failures are handled
      // inside the engine. Whatever was on disk before is still on disk.
      setNotice(`Sync stopped: local database error (${describe(e)})`);
    } finally {
      sweepingRef.current = false;
      setSweeping(false);
      await refresh().catch(() => {});
    }
  }, [refresh]);

  useEffect(() => {
    sweepRef.current = sweep;
  }, [sweep]);

  // Launch: open DB → recover rows stuck in "syncing" → first render → sweep.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const store = storeRef.current ?? (await openCaptureStore());
        if (cancelled) return;
        storeRef.current = store;

        const recovered = await recoverStuckSyncing(store);
        const recoveredPhoto = await recoverPendingPhoto(store);
        const rows = await refresh();
        removeOrphanFiles(rows.map((c) => c.localUri));
        if (cancelled) return;

        if (recovered.length > 0) {
          setNotice(
            `${recovered.length} upload${recovered.length === 1 ? ' was' : 's were'} interrupted last time and ${recovered.length === 1 ? 'has' : 'have'} been re-queued.`,
          );
        } else if (recoveredPhoto) {
          setNotice('Recovered a photo taken just before the app was closed.');
        }
        // Know whether we're online before the first sweep. Otherwise a launch in
        // airplane mode can race the NetInfo listener and burn an attempt on
        // every item for nothing.
        if (onlineRef.current === null) {
          try {
            const state = await NetInfo.fetch();
            if (onlineRef.current === null && state.isConnected !== null) {
              onlineRef.current = state.isConnected;
              setOnline(state.isConnected);
            }
          } catch {
            // unknown connectivity: just try
          }
        }
        if (cancelled) return;

        setInitError(null);
        setReady(true);
        void sweepRef.current();
      } catch (e) {
        if (!cancelled) setInitError(describe(e));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [initAttempt, refresh]);

  // Connectivity: sweep whenever we go from "not online" to online.
  useEffect(() => {
    return NetInfo.addEventListener((state) => {
      // isConnected, not isInternetReachable: the mock server is on the LAN and
      // must be reachable on a network with no route to the internet.
      const next = state.isConnected === null ? null : state.isConnected;
      const prev = onlineRef.current;
      onlineRef.current = next;
      setOnline(next);
      if (next === true && prev !== true) void sweepRef.current();
    });
  }, []);

  // Coming back to the foreground: timers don't run while backgrounded, so catch up.
  useEffect(() => {
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'active') void sweepRef.current();
    });
    return () => sub.remove();
  }, []);

  useEffect(() => {
    return () => {
      if (retryTimerRef.current) clearTimeout(retryTimerRef.current);
    };
  }, []);

  const runCapture = useCallback(
    async (action: (store: CaptureStore) => Promise<CaptureOutcome>) => {
      const store = storeRef.current;
      if (!store || capturingRef.current) return;
      capturingRef.current = true;
      setCapturing(true);
      try {
        const outcome = await action(store);
        // The row is in SQLite before we get here. Everything below is view + network.
        await refresh();
        setNotice(outcome.notice ?? null);
        if (outcome.kind === 'saved') void sweep();
      } catch (e) {
        setNotice(`Capture failed: ${describe(e)}`);
      } finally {
        capturingRef.current = false;
        setCapturing(false);
      }
    },
    [refresh, sweep],
  );

  const takePhoto = useCallback(() => void runCapture(capturePhoto), [runCapture]);
  const addMockVoiceNote = useCallback(() => void runCapture(captureMockVoiceNote), [runCapture]);

  const retry = useCallback(
    (id: string) => {
      void (async () => {
        const store = storeRef.current;
        if (!store) return;
        try {
          await manualRetry(store, id);
          await refresh();
          if (onlineRef.current === false) setNotice('Offline. It will upload when the connection returns.');
          void sweep();
        } catch (e) {
          setNotice(`Retry failed: ${describe(e)}`);
        }
      })();
    },
    [refresh, sweep],
  );

  const syncNow = useCallback(() => {
    if (onlineRef.current === false) {
      setNotice('Offline. Captures are safe on this device and will upload when the connection returns.');
      return;
    }
    void (async () => {
      const store = storeRef.current;
      if (!store) return;
      try {
        // "Now" means now: drop the backoff wait on error items (attempt counts
        // are kept). Skipped while a sweep is running so we never write over a
        // row the sweep is in the middle of.
        if (!sweepingRef.current) {
          for (const c of await store.all()) {
            if (sweepingRef.current) break;
            if (c.status === 'error' && c.nextRetryAt !== null) await store.put({ ...c, nextRetryAt: null });
          }
        }
      } catch (e) {
        setNotice(`Sync failed to start: ${describe(e)}`);
        return;
      }
      void sweep();
    })();
  }, [sweep]);

  const dismissNotice = useCallback(() => setNotice(null), []);
  const retryInit = useCallback(() => {
    setInitError(null);
    setInitAttempt((n) => n + 1);
  }, []);

  return {
    captures,
    ready,
    initError,
    online,
    sweeping,
    capturing,
    notice,
    dismissNotice,
    takePhoto,
    addMockVoiceNote,
    retry,
    syncNow,
    retryInit,
  };
}
