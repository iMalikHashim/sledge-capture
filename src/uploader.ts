import { SERVER_BASE_URL, UPLOAD_TIMEOUT_MS } from './config';
import { captureFileSize } from './files';
import type { Uploader } from './syncEngine';

/**
 * POSTs capture metadata to the mock server. Prototype shortcut: the file bytes
 * are NOT sent, only id/type/createdAt/sizeBytes. The local file is still
 * checked first, so a missing or empty payload shows up as an error on the item
 * instead of a "synced" row with nothing behind it.
 *
 * Throws on anything other than a 2xx. The message ends up in the item's lastError.
 */
export const uploadCapture: Uploader = async (c) => {
  const sizeBytes = captureFileSize(c.localUri);
  if (sizeBytes === null) throw new Error('Local file is missing');
  if (sizeBytes === 0) throw new Error('Local file is empty (0 bytes)');

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), UPLOAD_TIMEOUT_MS);

  let res: Response;
  try {
    res = await fetch(`${SERVER_BASE_URL}/upload`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': c.id },
      body: JSON.stringify({ id: c.id, type: c.type, createdAt: c.createdAt, sizeBytes }),
      signal: controller.signal,
    });
  } catch (e) {
    if (controller.signal.aborted) throw new Error(`Timed out after ${UPLOAD_TIMEOUT_MS / 1000}s`);
    const reason = e instanceof Error ? e.message : 'request failed';
    throw new Error(`Can't reach server: ${reason}`);
  } finally {
    clearTimeout(timer);
  }

  if (!res.ok) {
    let detail = '';
    try {
      detail = (await res.text()).slice(0, 120);
    } catch {
      // the status code alone is enough
    }
    throw new Error(`Server said ${res.status}${detail ? `: ${detail}` : ''}`);
  }
};
