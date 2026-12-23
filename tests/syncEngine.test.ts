import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  BACKOFF_CAP_MS,
  backoffMs,
  manualRetry,
  newCapture,
  nextDueAt,
  recoverStuckSyncing,
  syncSweep,
  type Capture,
  type CaptureStore,
  type Uploader,
} from '../src/syncEngine.ts';

/** In-memory store that records every write, so tests can assert on write order. */
function memoryStore(initial: Capture[] = []) {
  const rows = new Map<string, Capture>(initial.map((c) => [c.id, { ...c }]));
  const writes: Capture[] = [];
  const store: CaptureStore = {
    async all() {
      return [...rows.values()].map((c) => ({ ...c }));
    },
    async put(c) {
      rows.set(c.id, { ...c });
      writes.push({ ...c });
    },
  };
  const get = (id: string): Capture => {
    const c = rows.get(id);
    assert.ok(c, `capture ${id} is missing from the store`);
    return c;
  };
  return { store, rows, writes, get };
}

const ok: Uploader = async () => {};
const offline: Uploader = async () => {
  throw new Error('Network request failed');
};
const maxJitter = () => 1; // jitter factor 1.0
const minJitter = () => 0; // jitter factor 0.5

test('offline capture is never lost: a failing upload leaves it in the store as error', async () => {
  const { store, rows, get } = memoryStore([
    newCapture('a', 'photo', 'captures/a.jpg', 1_000),
    newCapture('b', 'voice', 'captures/b.txt', 2_000),
  ]);

  const result = await syncSweep(store, offline, 10_000, maxJitter);

  assert.deepEqual(result, { synced: [], failed: ['a', 'b'], skipped: [] });
  assert.equal(rows.size, 2, 'nothing was dropped');
  for (const id of ['a', 'b']) {
    const c = get(id);
    assert.equal(c.status, 'error');
    assert.equal(c.attempts, 1);
    assert.equal(c.lastError, 'Network request failed');
    assert.equal(c.nextRetryAt, 11_000, 'first retry is one backoff step away');
    assert.equal(c.localUri, `captures/${id}.${id === 'a' ? 'jpg' : 'txt'}`, 'payload reference untouched');
  }
});

test('backoff doubles from 1s, caps at 60s, and jitter stays within 0.5x-1.0x', () => {
  assert.deepEqual(
    [1, 2, 3, 4, 5, 6, 7, 8].map((n) => backoffMs(n, maxJitter)),
    [1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 60_000, 60_000],
  );
  assert.equal(backoffMs(1, minJitter), 500);
  assert.equal(backoffMs(50, minJitter), BACKOFF_CAP_MS / 2);
  assert.equal(backoffMs(5_000, maxJitter), BACKOFF_CAP_MS, 'huge attempt counts do not overflow');

  for (let attempt = 1; attempt <= 12; attempt++) {
    const ceiling = Math.min(BACKOFF_CAP_MS, 1_000 * 2 ** (attempt - 1));
    for (let i = 0; i < 200; i++) {
      const ms = backoffMs(attempt);
      assert.ok(ms >= ceiling / 2 && ms <= ceiling, `attempt ${attempt} gave ${ms}ms`);
    }
  }
});

test('items whose nextRetryAt is in the future are skipped, then picked up once due', async () => {
  const waiting: Capture = {
    ...newCapture('waiting', 'photo', 'captures/w.jpg', 1_000),
    status: 'error',
    attempts: 2,
    lastError: 'HTTP 500',
    nextRetryAt: 20_000,
  };
  const { store, get, writes } = memoryStore([waiting, newCapture('fresh', 'photo', 'captures/f.jpg', 2_000)]);
  const uploaded: string[] = [];
  const upload: Uploader = async (c) => {
    uploaded.push(c.id);
  };

  const early = await syncSweep(store, upload, 10_000);
  assert.deepEqual(early, { synced: ['fresh'], failed: [], skipped: ['waiting'] });
  assert.deepEqual(uploaded, ['fresh']);
  assert.ok(!writes.some((w) => w.id === 'waiting'), 'a skipped item is not written at all');
  assert.deepEqual(get('waiting'), waiting);
  assert.equal(nextDueAt(await store.all()), 20_000, 'the app can schedule a timer for this');

  const later = await syncSweep(store, upload, 20_000);
  assert.deepEqual(later, { synced: ['waiting'], failed: [], skipped: [] });
  assert.equal(get('waiting').status, 'synced');
  assert.equal(get('waiting').attempts, 3);
  assert.equal(nextDueAt(await store.all()), null);
});

test('kill mid-upload: "syncing" is on disk before the upload starts, and launch recovery resets it', async () => {
  const { store, get } = memoryStore([newCapture('a', 'photo', 'captures/a.jpg', 1_000)]);

  // The upload never settles, like a process that gets killed halfway through.
  let seenByUploader: Capture | undefined;
  const hangs: Uploader = (c) => {
    seenByUploader = c;
    return new Promise<void>(() => {});
  };
  void syncSweep(store, hangs, 5_000);
  await new Promise((resolve) => setImmediate(resolve));

  assert.ok(seenByUploader, 'upload started');
  assert.equal(get('a').status, 'syncing', 'status was persisted before the network call');
  assert.equal(get('a').attempts, 1);

  // "Relaunch": the same store contents, a new process.
  assert.deepEqual(await recoverStuckSyncing(store), ['a']);
  assert.equal(get('a').status, 'pending');
  assert.equal(get('a').nextRetryAt, null);

  // The retry reuses the same id, which is what makes it safe to resend blindly.
  const keys: string[] = [];
  const result = await syncSweep(store, async (c) => void keys.push(c.id), 6_000);
  assert.deepEqual(result.synced, ['a']);
  assert.deepEqual(keys, ['a']);
  assert.equal(get('a').status, 'synced');

  assert.deepEqual(await recoverStuckSyncing(store), [], 'recovery leaves non-syncing rows alone');
});

test('manual retry clears attempts and backoff, and the next sweep syncs it', async () => {
  const { store, get } = memoryStore([newCapture('a', 'voice', 'captures/a.txt', 1_000)]);

  await syncSweep(store, offline, 2_000, maxJitter);
  await syncSweep(store, offline, 3_000, maxJitter);
  assert.equal(get('a').status, 'error');
  assert.equal(get('a').attempts, 2);
  assert.equal(get('a').nextRetryAt, 5_000);

  // Without a manual retry the item is still backing off.
  assert.deepEqual((await syncSweep(store, ok, 3_001)).skipped, ['a']);

  assert.equal(await manualRetry(store, 'a'), true);
  assert.deepEqual(
    { status: get('a').status, attempts: get('a').attempts, lastError: get('a').lastError, nextRetryAt: get('a').nextRetryAt },
    { status: 'pending', attempts: 0, lastError: null, nextRetryAt: null },
  );

  assert.deepEqual(await syncSweep(store, ok, 3_002), { synced: ['a'], failed: [], skipped: [] });
  assert.equal(get('a').status, 'synced');
  assert.equal(get('a').attempts, 1);

  assert.equal(await manualRetry(store, 'a'), false, 'retry on a synced item is a no-op');
  assert.equal(await manualRetry(store, 'nope'), false, 'retry on an unknown id is a no-op');
  assert.equal(get('a').status, 'synced');
});

test('sweep uploads oldest first, one at a time, and one failure does not block the rest', async () => {
  const { store, get } = memoryStore([
    newCapture('third', 'photo', 'captures/3.jpg', 3_000),
    newCapture('first', 'photo', 'captures/1.jpg', 1_000),
    newCapture('second', 'voice', 'captures/2.txt', 2_000),
  ]);
  const order: string[] = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const upload: Uploader = async (c) => {
    order.push(c.id);
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise((resolve) => setTimeout(resolve, 5));
    inFlight--;
    if (c.id === 'second') throw new Error('HTTP 500: mock failure');
  };

  let t = 10_000;
  const result = await syncSweep(store, upload, () => (t += 100), maxJitter);

  assert.deepEqual(order, ['first', 'second', 'third']);
  assert.equal(maxInFlight, 1);
  assert.deepEqual(result, { synced: ['first', 'third'], failed: ['second'], skipped: [] });
  assert.equal(get('second').lastError, 'HTTP 500: mock failure');
  assert.ok((get('second').nextRetryAt ?? 0) > 10_000 + 1_000, 'backoff is measured from the moment of failure');
});

test('a synced capture is never uploaded again', async () => {
  const { store } = memoryStore([newCapture('a', 'photo', 'captures/a.jpg', 1_000)]);
  let calls = 0;
  const upload: Uploader = async () => {
    calls++;
  };
  await syncSweep(store, upload, 2_000);
  const second = await syncSweep(store, upload, 3_000);
  assert.equal(calls, 1);
  assert.deepEqual(second, { synced: [], failed: [], skipped: [] });
});

test('clock moved backwards: a retry time further away than the backoff cap is treated as due', async () => {
  const parked: Capture = {
    ...newCapture('a', 'photo', 'captures/a.jpg', 1_000),
    status: 'error',
    attempts: 3,
    lastError: 'HTTP 500',
    // Scheduled when the device clock read a day ahead of where it reads now.
    nextRetryAt: 86_400_000,
  };
  const { store, get } = memoryStore([parked]);

  const result = await syncSweep(store, ok, 10_000);

  assert.deepEqual(result, { synced: ['a'], failed: [], skipped: [] });
  assert.equal(get('a').status, 'synced');
});
