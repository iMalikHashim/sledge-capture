# Recording the demo (about 90 seconds)

## Before you hit record

Use a **release build**, not Expo Go. In Expo Go the JS comes from Metro on the laptop, so in airplane mode a killed app can't reopen. A release build carries its own bundle.

```bash
# Terminal 1: the mock server. Leave this visible for the last shot.
FAIL_RATE=0.5 npm run server     # 0.5 = very likely to see an error on camera; 0 = clean run

# Terminal 2: build + install once
npx expo run:android --variant release          # emulator: works with the default 10.0.2.2
# physical phone: bake in the laptop's LAN IP (the server prints it on start)
EXPO_PUBLIC_SERVER_URL=http://<LAN-IP>:8787 npx expo run:android --variant release
# or iOS
EXPO_PUBLIC_SERVER_URL=http://<LAN-IP>:8787 npx expo run:ios --configuration Release --device
```

Check the footer of the app shows the server URL you expect, and that one capture syncs while online. Then start clean: restart the mock server (it forgets everything) and, if you want an empty list, clear the app's data or reinstall.

## The script

| Time | Do | Say / show |
| --- | --- | --- |
| 0:00 | Airplane mode **on**. | Banner turns red: "Offline". |
| 0:10 | **Take photo**, then **Voice note (mock)**. | Two rows, both `PENDING`, "Not attempted yet". They're already in SQLite. |
| 0:25 | Kill the app from the app switcher. Reopen it. | Still offline, both rows still there, still `PENDING`. |
| 0:40 | Airplane mode **off**. | Banner goes green. Rows go `SYNCING` → `SYNCED` on their own, oldest first. |
| 0:55 | If one turns `ERROR`: either wait for the "auto-retry in Ns" countdown, or tap **Retry**. | Shows the server's message, the attempt count, then `SYNCED`. |
| 1:15 | Laptop: `curl localhost:8787/received` | Two keys, matching the short ids on the two rows. No duplicates even if one was retried. |

## Optional extra 20 seconds: kill during upload

Shows the stuck-`syncing` recovery.

1. Restart the server slow: `LATENCY_MS=8000 FAIL_RATE=0 npm run server`
2. Capture something while online. While the row says `SYNCING`, kill the app.
3. Reopen. A yellow note says the interrupted upload was re-queued, and the row syncs.
4. `curl localhost:8787/received` shows the key once.

## If something looks wrong

- Every upload fails with "Can't reach server": wrong URL (see the footer), phone not on the same Wi-Fi as the laptop, or the laptop firewall is blocking port 8787.
- Nothing ever errors: `FAIL_RATE` is 0 or you got lucky. Use `FAIL_RATE=0.7`.
- Items go to `ERROR` while in airplane mode: they shouldn't, the app doesn't attempt uploads while it knows it's offline. If the phone still reports a Wi-Fi connection (airplane mode with Wi-Fi left on), it will try, fail with "Can't reach server", and retry on its own once the server is reachable.
- The row you want is off screen: the list is oldest first, so new captures land at the bottom. Start from an empty list for the recording.
