import * as SQLite from 'expo-sqlite';

import type { Capture, CaptureStatus, CaptureStore, CaptureType } from './syncEngine';

// SQLite is the source of truth. React state is only ever a copy of what all() returns.

interface CaptureRow {
  id: string;
  type: string;
  local_uri: string;
  created_at: number;
  status: string;
  attempts: number;
  last_error: string | null;
  next_retry_at: number | null;
}

const TYPES: readonly CaptureType[] = ['photo', 'voice'];
const STATUSES: readonly CaptureStatus[] = ['pending', 'syncing', 'synced', 'error'];

function isCaptureType(v: string): v is CaptureType {
  return (TYPES as readonly string[]).includes(v);
}

function isCaptureStatus(v: string): v is CaptureStatus {
  return (STATUSES as readonly string[]).includes(v);
}

function fromRow(row: CaptureRow): Capture {
  // The CHECK constraints make a bad value here close to impossible. If it
  // happens anyway, surface the row as an error instead of hiding or dropping it.
  const statusOk = isCaptureStatus(row.status);
  return {
    id: row.id,
    type: isCaptureType(row.type) ? row.type : 'photo',
    localUri: row.local_uri,
    createdAt: row.created_at,
    status: isCaptureStatus(row.status) ? row.status : 'error',
    attempts: row.attempts,
    lastError: statusOk ? row.last_error : `Unreadable status "${row.status}" in local database`,
    nextRetryAt: row.next_retry_at,
  };
}

export async function openCaptureStore(): Promise<CaptureStore> {
  const db = await SQLite.openDatabaseAsync('captures.db');

  // WAL + synchronous=FULL: a put() that has resolved is on disk. Slower than
  // NORMAL, but writes here are a handful per capture and durability is the job.
  await db.execAsync(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = FULL;
    CREATE TABLE IF NOT EXISTS captures (
      id            TEXT PRIMARY KEY NOT NULL,
      type          TEXT NOT NULL CHECK (type IN ('photo', 'voice')),
      local_uri     TEXT NOT NULL,
      created_at    INTEGER NOT NULL,
      status        TEXT NOT NULL CHECK (status IN ('pending', 'syncing', 'synced', 'error')),
      attempts      INTEGER NOT NULL DEFAULT 0,
      last_error    TEXT,
      next_retry_at INTEGER
    );
  `);

  return {
    async all() {
      // rowid breaks ties between captures created in the same millisecond.
      const rows = await db.getAllAsync<CaptureRow>(
        'SELECT id, type, local_uri, created_at, status, attempts, last_error, next_retry_at FROM captures ORDER BY created_at ASC, rowid ASC',
      );
      return rows.map(fromRow);
    },

    async put(c) {
      // Upsert, not INSERT OR REPLACE: REPLACE deletes and re-inserts the row,
      // and I don't want a window where a capture doesn't exist.
      await db.runAsync(
        `INSERT INTO captures (id, type, local_uri, created_at, status, attempts, last_error, next_retry_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           type = excluded.type,
           local_uri = excluded.local_uri,
           created_at = excluded.created_at,
           status = excluded.status,
           attempts = excluded.attempts,
           last_error = excluded.last_error,
           next_retry_at = excluded.next_retry_at`,
        [c.id, c.type, c.localUri, c.createdAt, c.status, c.attempts, c.lastError, c.nextRetryAt],
      );
    },
  };
}
