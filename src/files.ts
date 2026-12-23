import { Directory, File, Paths } from 'expo-file-system';

// Capture payloads live in <documents>/captures/<id>.<ext>.
//
// The database stores the path RELATIVE to the documents directory
// ("captures/<id>.jpg"), not the absolute file:// URI. On iOS the absolute path
// of the app container can change across app updates and restores; a stored
// absolute URI would then point at nothing even though the file is fine.

const CAPTURES_DIR = 'captures';

function capturesDir(): Directory {
  const dir = new Directory(Paths.document, CAPTURES_DIR);
  if (!dir.exists) dir.create({ intermediates: true, idempotent: true });
  return dir;
}

function extensionOf(uri: string, fallback: string): string {
  const match = /\.([a-zA-Z0-9]{1,5})(?:\?.*)?$/.exec(uri);
  return match?.[1]?.toLowerCase() ?? fallback;
}

/** Resolve a stored relative path to a File in the current documents directory. */
export function captureFile(localUri: string): File {
  return new File(Paths.document, localUri);
}

/**
 * Copy a picked image out of the picker's cache into the documents directory.
 * Returns the relative path to store. Throws if the copy didn't produce a
 * non-empty file (source vanished, disk full, ...); the caller shows that to the user.
 */
export async function persistPickedFile(id: string, sourceUri: string): Promise<string> {
  const dest = new File(capturesDir(), `${id}.${extensionOf(sourceUri, 'jpg')}`);
  try {
    await new File(sourceUri).copy(dest);
    if (!dest.exists || dest.size === 0) throw new Error('copied file is empty');
  } catch (e) {
    removeQuietly(dest);
    throw e;
  }
  return `${CAPTURES_DIR}/${dest.name}`;
}

/** MOCKED voice note: a small text placeholder, no microphone involved. */
export async function writeMockVoiceNote(id: string, now: number): Promise<string> {
  const dest = new File(capturesDir(), `${id}.txt`);
  try {
    dest.create({ overwrite: true });
    await dest.write(`MOCK VOICE NOTE\nid: ${id}\nrecordedAt: ${new Date(now).toISOString()}\n`);
    if (dest.size === 0) throw new Error('placeholder file is empty');
  } catch (e) {
    removeQuietly(dest);
    throw e;
  }
  return `${CAPTURES_DIR}/${dest.name}`;
}

/** Size in bytes, or null if the file is missing. */
export function captureFileSize(localUri: string): number | null {
  const file = captureFile(localUri);
  return file.exists ? file.size : null;
}

/**
 * Delete files in captures/ that no row points at. These are left behind when
 * the app dies between "file copied" and "row inserted". Run once at launch,
 * before any capture can be in flight. Failures are ignored: an orphan only
 * wastes disk space.
 */
export function removeOrphanFiles(knownLocalUris: readonly string[]): number {
  let removed = 0;
  try {
    const known = new Set(knownLocalUris);
    for (const entry of capturesDir().list()) {
      if (entry instanceof File && !known.has(`${CAPTURES_DIR}/${entry.name}`)) {
        entry.delete();
        removed++;
      }
    }
  } catch {
    // best effort
  }
  return removed;
}

function removeQuietly(file: File): void {
  try {
    if (file.exists) file.delete();
  } catch {
    // nothing useful to do
  }
}
