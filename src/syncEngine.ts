// Sync engine. Framework-free on purpose: no React, no Expo, no SQLite imports,
// so the whole thing runs under `node --test`. The app plugs in a SQLite store
// and a fetch uploader; the tests plug in a Map and a fake.

export type CaptureType = 'photo' | 'voice';
export type CaptureStatus = 'pending' | 'syncing' | 'synced' | 'error';

export interface Capture {
  /** uuid. Also sent as the Idempotency-Key, so a retry can never duplicate. */
  id: string;
  type: CaptureType;
  localUri: string;
  /** epoch ms, device clock */
  createdAt: number;
  status: CaptureStatus;
  /** upload attempts since the last manual retry */
  attempts: number;
  lastError: string | null;
  /** epoch ms; null means "due now" */
  nextRetryAt: number | null;
}

export interface CaptureStore {
  all(): Promise<Capture[]>;
  put(c: Capture): Promise<void>;
}

/** Resolves on success, throws on any failure. */
export type Uploader = (c: Capture) => Promise<void>;

export interface SweepResult {
  synced: string[];
  failed: string[];
  skipped: string[];
}

export const BACKOFF_BASE_MS = 1_000;
export const BACKOFF_CAP_MS = 60_000;

export function newCapture(id: string, type: CaptureType, localUri: string, now: number): Capture {
  return {
    id,
    type,
    localUri,
    createdAt: now,
    status: 'pending',
    attempts: 0,
    lastError: null,
    nextRetryAt: null,
  };
}

/**
 * Delay before the next try, given how many attempts have already failed.
 * 1s, 2s, 4s ... capped at 60s, then multiplied by a jitter factor in [0.5, 1.0]
 * so a batch of failed items doesn't all come back at the same instant.
 */
export function backoffMs(attempt: number, random: () => number = Math.random): number {
  const n = Math.max(1, Math.floor(attempt));
  // Clamp the exponent: 2 ** 1000 is Infinity, and we hit the cap long before 2 ** 16 anyway.
  const raw = BACKOFF_BASE_MS * 2 ** Math.min(n - 1, 16);
  const jitter = 0.5 + random() * 0.5;
  return Math.round(Math.min(BACKOFF_CAP_MS, raw) * jitter);
}

/**
 * Run once on launch, before the first sweep. A row still marked "syncing" means
 * the process died mid-upload. We can't know whether the server got it, and we
 * don't need to: the idempotency key makes sending it again harmless.
 * Returns the ids that were reset.
 */
export async function recoverStuckSyncing(store: CaptureStore): Promise<string[]> {
  const recovered: string[] = [];
  for (const c of await store.all()) {
    if (c.status !== 'syncing') continue;
    await store.put({ ...c, status: 'pending', nextRetryAt: null });
    recovered.push(c.id);
  }
  return recovered;
}

/** User tapped Retry: back to pending, attempts and backoff cleared. Only acts on error items. */
export async function manualRetry(store: CaptureStore, id: string): Promise<boolean> {
  const c = (await store.all()).find((x) => x.id === id);
  if (!c || c.status !== 'error') return false;
  await store.put({ ...c, status: 'pending', attempts: 0, lastError: null, nextRetryAt: null });
  return true;
}

/** Earliest future retry time across the queue, or null if nothing is waiting on backoff. */
export function nextDueAt(captures: readonly Capture[]): number | null {
  let earliest: number | null = null;
  for (const c of captures) {
    if (c.status !== 'error' || c.nextRetryAt === null) continue;
    if (earliest === null || c.nextRetryAt < earliest) earliest = c.nextRetryAt;
  }
  return earliest;
}

function errorMessage(e: unknown): string {
  if (e instanceof Error && e.message) return e.message;
  if (typeof e === 'string' && e) return e;
  return 'Unknown upload error';
}

/**
 * One pass over the queue: oldest first, one upload at a time.
 *
 * The order of writes is the point of this function:
 *   1. "syncing" + attempts+1 is persisted BEFORE the upload starts, so a kill
 *      mid-upload leaves evidence that recoverStuckSyncing can act on.
 *   2. the outcome ("synced" or "error" + lastError + nextRetryAt) is persisted after.
 * A capture is never removed and never left without a status.
 *
 * `now` can be a timestamp or a clock function. The app passes Date.now so that
 * backoff is measured from when an upload actually failed, not from when the
 * sweep started (uploads are sequential and can each take seconds).
 *
 * Callers must not run two sweeps at once; the app guards this.
 */
export async function syncSweep(
  store: CaptureStore,
  upload: Uploader,
  now: number | (() => number),
  random: () => number = Math.random,
): Promise<SweepResult> {
  const clock = typeof now === 'function' ? now : () => now;
  const result: SweepResult = { synced: [], failed: [], skipped: [] };

  const queue = (await store.all())
    .filter((c) => c.status === 'pending' || c.status === 'error')
    .sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  for (const c of queue) {
    const wait = c.nextRetryAt === null ? 0 : c.nextRetryAt - clock();
    // A wait longer than the backoff cap can't have come from backoffMs. It
    // means the device clock was moved backwards after the failure, so treat
    // the item as due instead of leaving it parked for hours.
    if (wait > 0 && wait <= BACKOFF_CAP_MS) {
      result.skipped.push(c.id);
      continue;
    }

    const attempt: Capture = { ...c, status: 'syncing', attempts: c.attempts + 1, nextRetryAt: null };
    await store.put(attempt);

    try {
      await upload(attempt);
    } catch (e) {
      await store.put({
        ...attempt,
        status: 'error',
        lastError: errorMessage(e),
        nextRetryAt: clock() + backoffMs(attempt.attempts, random),
      });
      result.failed.push(c.id);
      continue;
    }

    await store.put({ ...attempt, status: 'synced', lastError: null, nextRetryAt: null });
    result.synced.push(c.id);
  }

  return result;
}
