import * as Crypto from 'expo-crypto';
import * as ImagePicker from 'expo-image-picker';
import { Platform } from 'react-native';

import { persistPickedFile, writeMockVoiceNote } from './files';
import { newCapture, type CaptureStore } from './syncEngine';

/** What the UI needs to know after a capture attempt. `notice` is always shown to the user. */
export type CaptureOutcome =
  | { kind: 'saved'; notice?: string }
  | { kind: 'cancelled'; notice?: string }
  | { kind: 'failed'; notice: string };

function describe(e: unknown): string {
  return e instanceof Error && e.message ? e.message : 'unknown error';
}

/**
 * The write-first step. File into the documents directory, then the row into
 * SQLite, and only then does this resolve. No network anywhere in this path.
 *
 * File before row, deliberately: if the app dies in between, the result is an
 * orphan file (cleaned up at next launch), never a row pointing at nothing.
 */
async function saveImage(store: CaptureStore, sourceUri: string): Promise<void> {
  const id = Crypto.randomUUID();
  const localUri = await persistPickedFile(id, sourceUri);
  await store.put(newCapture(id, 'photo', localUri, Date.now()));
}

async function pickFromLibrary(): Promise<ImagePicker.ImagePickerResult> {
  // The system photo picker runs out of process and needs no permission on
  // current iOS/Android. Older Android may ask; a denial comes back as a throw
  // or a cancel, both handled by the caller.
  return ImagePicker.launchImageLibraryAsync({ mediaTypes: ['images'], quality: 0.7 });
}

/** Camera if we can get it, photo library otherwise. Never throws. */
export async function capturePhoto(store: CaptureStore): Promise<CaptureOutcome> {
  let result: ImagePicker.ImagePickerResult | null = null;
  let notice: string | undefined;

  try {
    const permission = await ImagePicker.requestCameraPermissionsAsync();
    if (permission.granted) {
      result = await ImagePicker.launchCameraAsync({ mediaTypes: ['images'], quality: 0.7 });
    } else {
      notice = permission.canAskAgain
        ? 'Camera permission denied. Using the photo library instead.'
        : 'Camera permission is off for this app (enable it in Settings). Using the photo library instead.';
    }
  } catch {
    // No camera on this device (simulators land here).
    notice = 'Camera not available here. Using the photo library instead.';
  }

  if (result === null) {
    try {
      result = await pickFromLibrary();
    } catch (e) {
      return { kind: 'failed', notice: `${notice ? `${notice} ` : ''}Couldn't open the photo library: ${describe(e)}` };
    }
  }

  if (result.canceled) return { kind: 'cancelled', notice };

  const asset = result.assets[0];
  if (!asset) return { kind: 'failed', notice: 'The picker returned no image.' };

  try {
    await saveImage(store, asset.uri);
  } catch (e) {
    // Disk full, source file gone, database write refused. Nothing was half-saved.
    return { kind: 'failed', notice: `Photo was NOT saved: ${describe(e)}` };
  }
  return { kind: 'saved', notice };
}

/** MOCKED voice note: writes a small placeholder file. No microphone, no audio. Never throws. */
export async function captureMockVoiceNote(store: CaptureStore): Promise<CaptureOutcome> {
  try {
    const id = Crypto.randomUUID();
    const now = Date.now();
    const localUri = await writeMockVoiceNote(id, now);
    await store.put(newCapture(id, 'voice', localUri, now));
    return { kind: 'saved' };
  } catch (e) {
    return { kind: 'failed', notice: `Voice note was NOT saved: ${describe(e)}` };
  }
}

/**
 * Android can kill our activity while the camera app is in the foreground. The
 * photo isn't lost: the picker hands it back on next launch. Returns true if a
 * photo was recovered and saved.
 */
export async function recoverPendingPhoto(store: CaptureStore): Promise<boolean> {
  if (Platform.OS !== 'android') return false;
  try {
    const pending = await ImagePicker.getPendingResultAsync();
    if (!pending || !('assets' in pending) || !pending.assets) return false;
    const asset = pending.assets[0];
    if (!asset) return false;
    await saveImage(store, asset.uri);
    return true;
  } catch {
    return false;
  }
}
