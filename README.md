# Field Capture: offline capture + sync prototype

Take-home for Sledge. A single-screen React Native (Expo, TypeScript) app where you capture photos and voice notes with no connection, kill the app, reopen it, and nothing is gone. When the connection comes back the queue uploads by itself, and every item shows where it is: `pending`, `syncing`, `synced` or `error`.

I spent the time on the sync logic, not on features. One screen, no auth, no navigation.

## Run it

Needs Node 22.18+ (the tests run TypeScript directly with `node --test`).

```bash
npm install
npm run server      # mock upload API on :8787, fails ~30% of uploads
npm test            # sync engine tests, plain Node
npm run typecheck   # tsc --noEmit
```

Then the app, in a second terminal:

```bash
npx expo start                      # Expo Go, fine for poking around
npx expo run:android --variant release    # what I'd record the demo with
npx expo run:ios --configuration Release
```

**Server address.** `localhost` on a phone is the phone. The app picks a default that works on emulators (`10.0.2.2:8787` on the Android emulator, `localhost:8787` on the iOS simulator). On a physical device, point it at your laptop's LAN IP, with the phone on the same Wi-Fi:

```bash
EXPO_PUBLIC_SERVER_URL=http://192.168.1.23:8787 npx expo start
```

`npm run server` prints the addresses it's reachable on. The one config constant is in [`src/config.ts`](src/config.ts), and the app shows the URL it's using in the footer so a wrong address is obvious.

**Why a release build for the demo.** In Expo Go (or any dev build) the JavaScript is served by Metro on your laptop. Turn on airplane mode, kill the app, reopen it, and it can't load its own code. That's a dev-tooling limit, not an app one. A release build has the bundle inside it, so kill/reopen works offline like it would for a real user.

Mock server knobs: `FAIL_RATE=0.5 npm run server` (0 to 1), `LATENCY_MS=600`, `PORT=8787`. `curl localhost:8787/received` lists what it has.

## How it works

**SQLite is the source of truth.** A capture is a row in a `captures` table (`expo-sqlite`, WAL, `synchronous=FULL`). React state is only ever a copy of `SELECT * FROM captures`; after every capture and every sync step the UI re-reads from the database. There's no second copy of the queue in memory that could disagree with disk.

**Write first.** Capturing does two things and neither touches the network: copy the picked file into the app's documents directory, then insert the row as `pending`. Only after both have finished does the app try to sync. The picker's own file lives in a cache directory the OS is free to empty, which is why it gets copied. The row stores the path relative to the documents directory, because on iOS the absolute container path can change between app updates.

**The status is written before the upload, not after.** For each item the engine writes `syncing` and the incremented attempt count to SQLite, then starts the request, then writes `synced` or `error`. If the app dies mid-request, the database says so.

**Stuck-`syncing` recovery.** On launch, before anything else, any row still marked `syncing` is put back to `pending`. I can't know if the server received it. I don't need to.

**The idempotency key is the capture id.** The id is a UUID generated on the device at capture time and sent as `Idempotency-Key` on every attempt. The server keeps one copy per key and answers a repeat with `200 {duplicate: true}`. That one decision is what makes "just send it again" correct everywhere: after a crash, after a timeout, after a response that got lost.

**Retries.** A failed upload becomes `error` with the reason and a `nextRetryAt`. Backoff is exponential, 1s doubling to a 60s cap, times a random 0.5 to 1.0 so failed items don't all come back at once. A timer wakes the queue when the earliest one is due. Tapping Retry on an item resets its attempts and backoff and goes immediately. There's no maximum attempt count: a capture someone took in the field shouldn't get abandoned by a counter.

**When a sweep runs:** app launch, connection coming back (NetInfo), app returning to the foreground, the retry timer, after each new capture, and the Sync now button. Only one runs at a time; a request that arrives mid-sweep makes it go round once more afterwards. Uploads are sequential, oldest first. While the device reports offline the app doesn't attempt uploads at all, so items stay `pending` and don't rack up pointless failed attempts.

The engine ([`src/syncEngine.ts`](src/syncEngine.ts)) has no React, Expo or SQLite imports. It takes a store (`all()` / `put()`) and an uploader function, which is why it can be tested in plain Node.

```
src/syncEngine.ts      queue rules: sweep, backoff, recovery, manual retry
src/store.ts           SQLite implementation of the store
src/uploader.ts        fetch POST with the idempotency header + timeout
src/files.ts           copying captures into the documents directory
src/capture.ts         camera / library / mock voice note → file → row
src/useCaptureQueue.ts wiring: launch, NetInfo, timer, sweep guard
App.tsx                the screen
mock-server.mjs        flaky upload endpoint, no dependencies
tests/                 node --test
```

## Failure modes

| What goes wrong | What happens |
| --- | --- |
| **Killed during capture** (between picking and saving) | The file is copied before the row is inserted. Worst case is a file with no row, which is deleted at next launch. Never a row pointing at nothing. If it dies before the copy, that capture never reached the list, the user never saw it as saved. On Android, where the OS can kill the app while the camera is open, the photo is picked up on next launch via the picker's pending result. |
| **Killed during upload** | The row says `syncing`. Launch recovery flips it to `pending` and it's sent again with the same key. |
| **Server stored it, response never arrived** | Looks like any other failure from the phone: `error`, retry. The retry hits the dedupe path and gets `200 duplicate`. One copy on the server. The mock server does this on purpose for half of its failures so the path is actually exercised. |
| **Request hangs** | 15s timeout per upload, then it's a normal failure. One stuck request can't freeze the queue. |
| **Local file missing or empty** | Checked before each upload. The item goes to `error` with "Local file is missing" instead of being reported as synced with nothing behind it. The row stays so the user can see something was lost. |
| **Storage full** | The file copy or the insert throws. The user gets a visible "NOT saved" message and no half-written row or file is left. Everything already captured is untouched. |
| **Permission denied** | Camera refused: a message says so and the photo library opens instead (the system picker needs no permission). Never a crash. |
| **Clock skew** | `createdAt` is device time, so it's only good for ordering on this device (ties broken by insert order). If the clock jumps backwards after a failure, `nextRetryAt` could be hours away; the engine treats any wait longer than the 60s cap as due. |
| **Database won't open** | Full-screen message with a Try again button. No fallback to an in-memory queue, because that would accept captures it can't keep. |

## What I'd add for production

- **Background uploads.** Right now syncing only happens while the app is open. Real version: iOS background `URLSession` / Android WorkManager so the queue drains with the app closed.
- **Chunked, resumable uploads.** A 40MB video over a bad site connection shouldn't restart from zero. Something like tus, with the offset stored per capture.
- **Auth refresh mid-queue.** A 401 should pause the whole queue, refresh once, and resume. Not mark every item as failed.
- **Treat errors differently.** 5xx and network errors retry; a 4xx like 413 or 422 never will, so it should stop and say why.
- **Conflict policy.** Captures here are append-only so there's nothing to conflict. Once they can be edited or deleted on two devices, that needs an explicit rule.
- **Server-assigned ordering.** Device clocks lie. The server should stamp a sequence on receipt and that should be the order everyone else sees.
- Checksum sent with each upload, so the server can reject a corrupted file. Cleaning up local files some time after sync. Parallel uploads with a small limit.

## Limitations, honestly

- **The voice note is mocked.** The button writes a small text placeholder file. No microphone, no audio. It goes through the exact same save and sync path as a photo.
- **Uploads are metadata only.** The request body is `{id, type, createdAt, sizeBytes}` as JSON. The file itself isn't sent. The local file is still required to exist.
- **The server is a mock.** In-memory, forgets everything on restart, random failures.
- Sync runs in the foreground only.
- One dependency beyond the brief: `expo-crypto`, for `randomUUID()`. Also `react-native-safe-area-context` for the notch and `expo-build-properties` to allow plain-http to the mock server in an Android release build.

## What I tested, and how

Automated: `npm test` runs 8 tests against the engine. They cover: a failing upload leaves the item in the store as `error`; the backoff curve and its cap; not-yet-due items are skipped and not written; kill mid-upload (`syncing` is on disk before the request, launch recovery resets it); manual retry; ordering and one-at-a-time; a synced item is never re-sent; clock moved backwards.

On a device: a release build on an Android 15 emulator (Pixel 8), against the mock server. Airplane mode on, captured a voice note and a camera photo, both `pending`; force-stopped and reopened still offline, both still there with zero attempts; airplane mode off, both synced without touching anything. Then with `FAIL_RATE=0.8`: items went to `error`, backed off, retried on their own, and a "stored but response lost" failure came back as a duplicate with one copy on the server. Killed the app during an 8 second upload: reopened to "1 upload was interrupted last time and has been re-queued", synced, one copy on the server. Stopped the server, let an item back off to about a minute, started the server, tapped Retry: uploaded a second later. Denied the camera permission: message shown, library opened, no crash.

Not run on iOS or on a physical phone. Nothing in the code is Android-specific apart from the pending-camera-result recovery, but I haven't seen it run there.

[RECORDING.md](RECORDING.md) has the demo steps.
