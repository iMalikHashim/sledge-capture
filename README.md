# Field Capture

Take-home for Sledge. A small React Native app (Expo + TypeScript) for capturing photos and voice notes with no signal. Captures are saved on the phone first and uploaded when the connection is back. Each one shows its state: pending, syncing, synced or error.

It's one screen. I put the time into the sync logic and kept everything else minimal.

## Running it

You need Node 22.18 or newer.

```bash
npm install
npm run server     # mock upload API on port 8787
npm test           # sync engine tests
```

In another terminal, start the app:

```bash
npx expo run:android --variant release
# or
npx expo run:ios --configuration Release
```

`npx expo start` with Expo Go also works for a quick look, but use a release build to try the offline flow. In Expo Go the JS is served from your laptop, so if you kill the app in airplane mode it can't load itself again.

### Pointing the app at the server

On an emulator there's nothing to set up. The Android emulator reaches your machine at `10.0.2.2` and the iOS simulator uses `localhost`, and the app picks the right one.

On a real phone, `localhost` is the phone, so give it your laptop's IP. Phone and laptop need to be on the same Wi-Fi.

```bash
EXPO_PUBLIC_SERVER_URL=http://192.168.1.23:8787 npx expo run:android --variant release
```

The server prints its LAN addresses when it starts. The app shows the URL it's using at the bottom of the screen, and the setting lives in `src/config.ts`.

### Mock server

It fails about 30% of uploads so you can see errors and retries.

```bash
FAIL_RATE=0.6 npm run server         # more failures
FAIL_RATE=0 npm run server           # none
curl localhost:8787/received         # what it has stored
```

### Trying the offline flow

1. Turn on airplane mode.
2. Take a photo and add a voice note. Both show as pending.
3. Kill the app and open it again. Both are still there.
4. Turn airplane mode off. They upload on their own.
5. If one fails, it retries by itself after a short wait, or you can tap Retry.
6. `curl localhost:8787/received` shows both.

## How it works

SQLite is the source of truth. Every capture is a row in one table, and the list on screen is always read back from that table. I don't keep a second copy of the queue in memory, so the UI can't disagree with what's on disk.

Saving a capture never touches the network. The file is copied into the app's documents folder (the picker's own file sits in a cache the OS can clear), then the row is inserted as pending. Only after that does the app try to upload.

Before each upload the row is marked syncing and the attempt count goes up, and that is written to disk before the request starts. So if the app dies halfway, the database shows it. On the next launch anything still marked syncing goes back to pending and is sent again.

Sending again is safe because the capture's id is also the idempotency key. It's a UUID made on the phone and sent as an `Idempotency-Key` header on every attempt. The server keeps one copy per key and replies "duplicate" to repeats. That covers crashes, timeouts, and the case where the server saved the upload but the response never made it back.

Failed uploads retry with exponential backoff: 1s, 2s, 4s and so on up to 60s, with some jitter so a batch of failures doesn't all retry at the same moment. Retry on an item skips the wait and resets its attempt count. There's no retry limit. I didn't want a counter deciding that someone's site photo gets dropped.

The queue runs on launch, when the connection comes back, when the app returns to the foreground, when a retry is due, after a new capture, and from the Sync now button. One run at a time, oldest first. While the phone is offline it doesn't try at all, so items stay pending and don't pile up failed attempts.

The sync rules are in `src/syncEngine.ts`, which doesn't import React, Expo or SQLite. It takes a store and an upload function, so the tests run in plain Node.

```
src/syncEngine.ts       queue rules: sweep, backoff, recovery, retry
src/store.ts            SQLite store
src/uploader.ts         the POST request
src/files.ts            copying captures into app storage
src/capture.ts          camera, library, mock voice note
src/useCaptureQueue.ts  connects everything to the screen
App.tsx                 the screen
mock-server.mjs         the flaky upload endpoint
tests/                  sync engine tests
```

## Failure modes

Killed while capturing. The file is copied before the row is inserted, so the worst case is a file with no row, and that gets cleaned up on the next launch. You never get a row with no file behind it. On Android the system can kill the app while the camera is open; the photo is picked up on the next launch.

Killed while uploading. The row is still marked syncing, so on launch it goes back to pending and is sent again with the same key.

Server saved it but the response was lost. To the phone this is just a failed upload, so it retries. The server recognises the key and answers "duplicate", and there's still only one copy. The mock server does this on purpose for half its failures.

Request hangs. Each upload times out after 15 seconds and is then handled like any other failure, so one stuck request doesn't block the queue.

File missing or empty. The file is checked before every upload. If it's gone, the item shows an error saying so. I'd rather show that than mark it synced.

Storage full. The copy or the insert fails, the app says the capture was not saved, and nothing half-written is left behind. Earlier captures aren't affected.

Permission denied. If the camera is refused, the app says so and opens the photo library, which doesn't need a permission.

Clock changes. Capture times come from the phone's clock, so they're only good for ordering on that phone. If the clock jumps back after a failure, the next retry could look hours away, so any wait longer than the 60s cap is treated as due.

Database won't open. The app shows an error with a Try again button. It doesn't fall back to memory, because then it would accept captures it can't keep.

## What I'd add for production

- Background uploads (background URLSession on iOS, WorkManager on Android). Right now sync only runs while the app is open.
- Chunked, resumable uploads, so a large file on a bad connection doesn't start over.
- Auth handling: on a 401, pause the queue, refresh the token once, carry on.
- Different handling per error type. A 5xx should retry. A 413 or 422 never will, so it should stop and say why.
- A conflict policy. Captures are append-only here so nothing can conflict, but edits or deletes from two devices would need a rule.
- Ordering assigned by the server, since device clocks can't be trusted.
- A checksum with each upload, cleanup of local files after sync, and a few uploads in parallel.

## Limitations

- The voice note is mocked. The button writes a small placeholder text file. No microphone and no audio. It goes through the same save and sync path as a photo.
- Uploads send metadata only (id, type, created time, file size). The file itself isn't sent.
- The server is a mock. It keeps everything in memory and forgets it on restart.
- I've run this on an Android emulator. I haven't run it on iOS.
- Three packages beyond the ones in the brief: `expo-crypto` for UUIDs, `react-native-safe-area-context` for the notch, and `expo-build-properties` so an Android release build can talk to the mock server over plain http.

`RECORDING.md` has the steps I used for the demo video.
