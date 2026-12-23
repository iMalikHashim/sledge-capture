import { Platform } from 'react-native';

// ─────────────────────────────────────────────────────────────────────────────
// SERVER_BASE_URL: the one place the mock server address is configured.
//
// "localhost" on a phone means the phone itself, not your laptop, so:
//   - iOS simulator      → http://localhost:8787   (shares the Mac's network)
//   - Android emulator   → http://10.0.2.2:8787    (the emulator's alias for the host)
//   - Physical device    → http://<your-laptop-LAN-IP>:8787, phone on the same Wi-Fi.
//                          `npm run server` prints the LAN IPs it can be reached on.
//
// The defaults below cover both emulators. For a physical device, either edit
// the fallback here or set it when starting/building:
//   EXPO_PUBLIC_SERVER_URL=http://192.168.1.23:8787 npx expo start
// ─────────────────────────────────────────────────────────────────────────────
const EMULATOR_DEFAULT = Platform.OS === 'android' ? 'http://10.0.2.2:8787' : 'http://localhost:8787';

export const SERVER_BASE_URL: string = (process.env.EXPO_PUBLIC_SERVER_URL ?? EMULATOR_DEFAULT).replace(/\/+$/, '');

/** Give up on a single upload after this long, so one hung request can't stall the queue. */
export const UPLOAD_TIMEOUT_MS = 15_000;
