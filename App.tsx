import { StatusBar } from 'expo-status-bar';
import { useEffect, useState } from 'react';
import { ActivityIndicator, FlatList, Image, Platform, Pressable, StyleSheet, Text, View } from 'react-native';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';

import { SERVER_BASE_URL } from './src/config';
import { captureFile } from './src/files';
import type { Capture, CaptureStatus } from './src/syncEngine';
import { useCaptureQueue } from './src/useCaptureQueue';

const STATUS_STYLE: Record<CaptureStatus, { label: string; fg: string; bg: string }> = {
  pending: { label: 'PENDING', fg: '#8A5A00', bg: '#FFF1CC' },
  syncing: { label: 'SYNCING', fg: '#0B4FB3', bg: '#DCE9FF' },
  synced: { label: 'SYNCED', fg: '#17663A', bg: '#D9F2E3' },
  error: { label: 'ERROR', fg: '#A3261B', bg: '#FDE0DC' },
};

const MONO = Platform.select({ ios: 'Menlo', default: 'monospace' });

function formatTime(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/** Ticks once a second, but only while something on screen is counting down. */
function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [active]);
  return now;
}

function Thumbnail({ capture }: { capture: Capture }) {
  const [broken, setBroken] = useState(false);
  if (capture.type === 'voice') {
    return (
      <View style={[styles.thumb, styles.thumbVoice]}>
        <Text style={styles.thumbGlyph}>🎙</Text>
      </View>
    );
  }
  if (broken) {
    return (
      <View style={[styles.thumb, styles.thumbBroken]}>
        <Text style={styles.thumbBrokenText}>no file</Text>
      </View>
    );
  }
  return <Image source={{ uri: captureFile(capture.localUri).uri }} style={styles.thumb} onError={() => setBroken(true)} />;
}

function CaptureRow({ capture, now, onRetry }: { capture: Capture; now: number; onRetry: (id: string) => void }) {
  const status = STATUS_STYLE[capture.status];
  const retryIn = capture.status === 'error' && capture.nextRetryAt !== null ? Math.max(0, Math.ceil((capture.nextRetryAt - now) / 1000)) : null;

  return (
    <View style={styles.row}>
      <Thumbnail capture={capture} />
      <View style={styles.rowBody}>
        <View style={styles.rowTop}>
          <Text style={styles.rowTitle}>{capture.type === 'photo' ? 'Photo' : 'Voice note (mock)'}</Text>
          <View style={[styles.chip, { backgroundColor: status.bg }]}>
            {capture.status === 'syncing' ? <ActivityIndicator size="small" color={status.fg} style={styles.chipSpinner} /> : null}
            <Text style={[styles.chipText, { color: status.fg }]}>{status.label}</Text>
          </View>
        </View>

        <Text style={styles.rowMeta}>
          {formatTime(capture.createdAt)} · <Text style={styles.mono}>{capture.id.slice(0, 8)}</Text>
        </Text>
        <Text style={styles.rowMeta}>
          {capture.attempts === 0 ? 'Not attempted yet' : `${capture.attempts} attempt${capture.attempts === 1 ? '' : 's'}`}
          {retryIn !== null ? (retryIn > 0 ? ` · auto-retry in ${retryIn}s` : ' · retrying…') : ''}
        </Text>

        {capture.status === 'error' ? (
          <View style={styles.errorLine}>
            <Text style={styles.errorText} numberOfLines={2}>
              {capture.lastError ?? 'Upload failed'}
            </Text>
            <Pressable
              onPress={() => onRetry(capture.id)}
              hitSlop={8}
              style={({ pressed }) => [styles.retryButton, pressed && styles.pressed]}
              accessibilityRole="button"
              accessibilityLabel="Retry upload"
            >
              <Text style={styles.retryText}>Retry</Text>
            </Pressable>
          </View>
        ) : null}
      </View>
    </View>
  );
}

function Screen() {
  const q = useCaptureQueue();

  const counts: Record<CaptureStatus, number> = { pending: 0, syncing: 0, synced: 0, error: 0 };
  for (const c of q.captures) counts[c.status]++;
  const now = useNow(q.captures.some((c) => c.status === 'error' && c.nextRetryAt !== null));

  if (q.initError) {
    return (
      <SafeAreaView style={[styles.screen, styles.centered]}>
        <Text style={styles.fatalTitle}>Couldn't open local storage</Text>
        <Text style={styles.fatalBody}>{q.initError}</Text>
        <Text style={styles.fatalBody}>Nothing has been deleted. Captures already saved are still on this device.</Text>
        <Pressable onPress={q.retryInit} style={({ pressed }) => [styles.button, styles.fatalButton, styles.buttonPrimary, pressed && styles.pressed]}>
          <Text style={styles.buttonPrimaryText}>Try again</Text>
        </Pressable>
      </SafeAreaView>
    );
  }

  const offline = q.online === false;
  const waiting = counts.pending + counts.error;

  return (
    <SafeAreaView style={styles.screen} edges={['top', 'left', 'right']}>
      <StatusBar style="dark" />

      <View style={styles.header}>
        <Text style={styles.title}>Field Capture</Text>
        <View style={[styles.netPill, offline ? styles.netOffline : q.online ? styles.netOnline : styles.netUnknown]}>
          <View style={[styles.netDot, { backgroundColor: offline ? '#A3261B' : q.online ? '#1E8A4C' : '#8A8F98' }]} />
          <Text style={[styles.netText, { color: offline ? '#A3261B' : q.online ? '#17663A' : '#5B616B' }]}>
            {offline ? 'Offline' : q.online ? 'Online' : 'Checking…'}
          </Text>
        </View>
      </View>

      {offline ? (
        <View style={styles.offlineBanner}>
          <Text style={styles.offlineBannerText}>
            No connection. Captures are saved on this device and upload automatically when you're back online.
          </Text>
        </View>
      ) : null}

      <View style={styles.actions}>
        <Pressable
          onPress={q.takePhoto}
          disabled={!q.ready || q.capturing}
          style={({ pressed }) => [styles.button, styles.buttonPrimary, (!q.ready || q.capturing) && styles.disabled, pressed && styles.pressed]}
          accessibilityRole="button"
        >
          <Text style={styles.buttonPrimaryText}>Take photo</Text>
        </Pressable>
        <Pressable
          onPress={q.addMockVoiceNote}
          disabled={!q.ready || q.capturing}
          style={({ pressed }) => [styles.button, styles.buttonSecondary, (!q.ready || q.capturing) && styles.disabled, pressed && styles.pressed]}
          accessibilityRole="button"
        >
          <Text style={styles.buttonSecondaryText}>Voice note (mock)</Text>
        </Pressable>
      </View>

      {q.notice ? (
        <Pressable onPress={q.dismissNotice} style={styles.notice} accessibilityRole="button" accessibilityLabel="Dismiss message">
          <Text style={styles.noticeText}>{q.notice}</Text>
          <Text style={styles.noticeDismiss}>✕</Text>
        </Pressable>
      ) : null}

      <View style={styles.listHeader}>
        <View style={styles.listHeaderText}>
          <Text style={styles.listTitle}>Captures · oldest first</Text>
          <Text style={styles.listSummary}>
            {counts.pending} pending · {counts.syncing} syncing · {counts.error} error · {counts.synced} synced
          </Text>
        </View>
        <Pressable
          onPress={q.syncNow}
          disabled={!q.ready || q.sweeping}
          style={({ pressed }) => [styles.syncButton, (!q.ready || q.sweeping) && styles.disabled, pressed && styles.pressed]}
          accessibilityRole="button"
        >
          {q.sweeping ? <ActivityIndicator size="small" color="#1B2330" style={styles.chipSpinner} /> : null}
          <Text style={styles.syncButtonText}>{q.sweeping ? 'Syncing' : 'Sync now'}</Text>
        </Pressable>
      </View>

      {!q.ready ? (
        <View style={styles.centered}>
          <ActivityIndicator />
        </View>
      ) : (
        <FlatList
          data={q.captures}
          keyExtractor={(c) => c.id}
          renderItem={({ item }) => <CaptureRow capture={item} now={now} onRetry={q.retry} />}
          ItemSeparatorComponent={() => <View style={styles.separator} />}
          contentContainerStyle={q.captures.length === 0 ? styles.emptyContainer : styles.listContent}
          ListEmptyComponent={
            <Text style={styles.emptyText}>Nothing captured yet.{'\n'}Take a photo or add a voice note. It works offline.</Text>
          }
        />
      )}

      <SafeAreaView edges={['bottom']} style={styles.footer}>
        <Text style={styles.footerText} numberOfLines={1}>
          {waiting > 0 ? `${waiting} waiting to upload · ` : ''}server <Text style={styles.mono}>{SERVER_BASE_URL}</Text>
        </Text>
      </SafeAreaView>
    </SafeAreaView>
  );
}

export default function App() {
  return (
    <SafeAreaProvider>
      <Screen />
    </SafeAreaProvider>
  );
}

const INK = '#1B2330';
const MUTED = '#5B616B';
const LINE = '#E3E6EB';

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: '#F6F7F9' },
  centered: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 24 },
  pressed: { opacity: 0.6 },
  disabled: { opacity: 0.45 },
  mono: { fontFamily: MONO },

  header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 16, paddingTop: 12, paddingBottom: 10 },
  title: { fontSize: 22, fontWeight: '700', color: INK },
  netPill: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 10, paddingVertical: 5, borderRadius: 999 },
  netOnline: { backgroundColor: '#D9F2E3' },
  netOffline: { backgroundColor: '#FDE0DC' },
  netUnknown: { backgroundColor: '#E9EBEF' },
  netDot: { width: 8, height: 8, borderRadius: 4, marginRight: 6 },
  netText: { fontSize: 13, fontWeight: '600' },

  offlineBanner: { backgroundColor: '#A3261B', paddingHorizontal: 16, paddingVertical: 9 },
  offlineBannerText: { color: '#FFFFFF', fontSize: 13, lineHeight: 18 },

  actions: { flexDirection: 'row', gap: 10, paddingHorizontal: 16, paddingTop: 12 },
  button: { flex: 1, minHeight: 48, borderRadius: 10, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 12 },
  buttonPrimary: { backgroundColor: INK },
  buttonPrimaryText: { color: '#FFFFFF', fontSize: 15, fontWeight: '600' },
  buttonSecondary: { backgroundColor: '#FFFFFF', borderWidth: 1, borderColor: '#C9CED6' },
  buttonSecondaryText: { color: INK, fontSize: 15, fontWeight: '600' },

  notice: { flexDirection: 'row', alignItems: 'flex-start', marginHorizontal: 16, marginTop: 12, padding: 11, borderRadius: 8, backgroundColor: '#FFF1CC' },
  noticeText: { flex: 1, color: '#5C3D00', fontSize: 13, lineHeight: 18 },
  noticeDismiss: { color: '#8A5A00', fontSize: 14, paddingLeft: 10 },

  listHeader: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 16, paddingTop: 18, paddingBottom: 8 },
  listHeaderText: { flex: 1 },
  listTitle: { fontSize: 13, fontWeight: '700', color: INK, textTransform: 'uppercase', letterSpacing: 0.6 },
  listSummary: { fontSize: 12, color: MUTED, marginTop: 2 },
  syncButton: { flexDirection: 'row', alignItems: 'center', minHeight: 36, paddingHorizontal: 12, borderRadius: 8, backgroundColor: '#FFFFFF', borderWidth: 1, borderColor: '#C9CED6' },
  syncButtonText: { fontSize: 13, fontWeight: '600', color: INK },

  listContent: { paddingBottom: 16, backgroundColor: '#FFFFFF', borderTopWidth: 1, borderBottomWidth: 1, borderColor: LINE },
  emptyContainer: { flexGrow: 1, alignItems: 'center', justifyContent: 'center', padding: 32 },
  emptyText: { textAlign: 'center', color: MUTED, fontSize: 14, lineHeight: 21 },
  separator: { height: 1, backgroundColor: LINE, marginLeft: 76 },

  row: { flexDirection: 'row', paddingHorizontal: 16, paddingVertical: 12, backgroundColor: '#FFFFFF' },
  rowBody: { flex: 1, marginLeft: 12 },
  rowTop: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: 3 },
  rowTitle: { fontSize: 15, fontWeight: '600', color: INK },
  rowMeta: { fontSize: 12, color: MUTED, lineHeight: 17 },

  thumb: { width: 48, height: 48, borderRadius: 8, backgroundColor: '#E9EBEF' },
  thumbVoice: { alignItems: 'center', justifyContent: 'center', backgroundColor: '#E6E4F7' },
  thumbGlyph: { fontSize: 22 },
  thumbBroken: { alignItems: 'center', justifyContent: 'center', backgroundColor: '#FDE0DC' },
  thumbBrokenText: { fontSize: 10, color: '#A3261B', fontWeight: '600' },

  chip: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 8, paddingVertical: 3, borderRadius: 6 },
  chipSpinner: { marginRight: 5, transform: [{ scale: 0.7 }] },
  chipText: { fontSize: 11, fontWeight: '700', letterSpacing: 0.5 },

  errorLine: { flexDirection: 'row', alignItems: 'center', marginTop: 6 },
  errorText: { flex: 1, fontSize: 12, color: '#A3261B', lineHeight: 16 },
  retryButton: { marginLeft: 10, minHeight: 32, paddingHorizontal: 14, borderRadius: 8, backgroundColor: '#A3261B', alignItems: 'center', justifyContent: 'center' },
  retryText: { color: '#FFFFFF', fontSize: 13, fontWeight: '700' },

  fatalTitle: { fontSize: 18, fontWeight: '700', color: INK, marginBottom: 8, textAlign: 'center' },
  fatalButton: { flex: 0, alignSelf: 'stretch', marginTop: 8 },
  fatalBody: { fontSize: 14, color: MUTED, textAlign: 'center', marginBottom: 12, lineHeight: 20 },

  footer: { borderTopWidth: 1, borderColor: LINE, backgroundColor: '#F6F7F9' },
  footerText: { fontSize: 11, color: MUTED, paddingHorizontal: 16, paddingVertical: 8 },
});
