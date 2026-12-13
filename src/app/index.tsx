import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  RecordingPresets,
  requestRecordingPermissionsAsync,
  setAudioModeAsync,
  useAudioPlayer,
  useAudioPlayerStatus,
  useAudioRecorder,
  useAudioRecorderState,
} from 'expo-audio';
import { activateKeepAwakeAsync, deactivateKeepAwake } from 'expo-keep-awake';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { setProximityScreenEnabled } from '../../modules/proximity-screen';
import {
  Alert,
  FlatList,
  Pressable,
  SafeAreaView,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';

const STORAGE_KEY = 'snore_tracker_sessions_v1';
const KEEP_AWAKE_TAG = 'snore-tracker-recording';

const RECORDING_OPTIONS = {
  ...RecordingPresets.LOW_QUALITY,
  isMeteringEnabled: true,
};

type SoundEvent = {
  id: string;
  timestampMs: number;
  timeLabel: string;
  offsetSec: number;
  durationSec: number;
  peakDb: number;
};

type SleepSession = {
  id: string;
  dateLabel: string; // 例: 2026/12/12
  rangeLabel: string; // 例: 23:15〜06:30
  startedAtMs: number;
  endedAtMs: number;
  durationSec: number;
  audioUri: string | null;
  events: SoundEvent[];
};

type ActiveEvent = {
  startMs: number;
  lastLoudMs: number;
  peakDb: number;
};

const MIN_DURATION_MS = 300;
const SILENCE_GAP_MS = 600;

const pad = (n: number) => String(n).padStart(2, '0');

function formatSec(totalSec: number) {
  const sec = Math.max(0, Math.floor(totalSec));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  return h > 0 ? `${pad(h)}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

function formatDate(ms: number) {
  const d = new Date(ms);
  return `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())}`;
}

function formatHM(ms: number) {
  const d = new Date(ms);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function formatHMS(ms: number) {
  const d = new Date(ms);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function buildEvent(ev: ActiveEvent, recordingStartMs: number): SoundEvent | null {
  const durationMs = Math.max(100, ev.lastLoudMs - ev.startMs);
  if (durationMs < MIN_DURATION_MS) return null;
  return {
    id: `${ev.startMs}-${Math.random().toString(36).slice(2, 6)}`,
    timestampMs: ev.startMs,
    timeLabel: formatHMS(ev.startMs),
    offsetSec: Math.max(0, (ev.startMs - recordingStartMs) / 1000),
    durationSec: durationMs / 1000,
    peakDb: ev.peakDb,
  };
}

/** セッションの開始〜終了時刻（最低6時間分）の1時間ごとカウントを集計 */
function buildHourlyBuckets(session: SleepSession) {
  const startHourDate = new Date(session.startedAtMs);
  startHourDate.setMinutes(0, 0, 0);
  const startHourMs = startHourDate.getTime();

  const endHourDate = new Date(session.endedAtMs);
  endHourDate.setMinutes(0, 0, 0);
  const spanHours = Math.max(
    6,
    Math.floor((endHourDate.getTime() - startHourMs) / 3600000) + 1
  );

  const buckets = Array.from({ length: spanHours }, (_, i) => {
    const slotMs = startHourMs + i * 3600000;
    const hour = new Date(slotMs).getHours();
    return { key: `${slotMs}`, label: `${hour}時`, count: 0 };
  });

  for (const ev of session.events) {
    const idx = Math.floor((ev.timestampMs - startHourMs) / 3600000);
    if (idx >= 0 && idx < buckets.length) {
      buckets[idx].count += 1;
    }
  }
  return buckets;
}

export default function HomeScreen() {
  const recorder = useAudioRecorder(RECORDING_OPTIONS);
  const recState = useAudioRecorderState(recorder, 100);

  const [tab, setTab] = useState<'record' | 'history'>('record');
  const [threshold, setThreshold] = useState(-25);
  const [currentEvents, setCurrentEvents] = useState<SoundEvent[]>([]);
  const [sessions, setSessions] = useState<SleepSession[]>([]);
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(null);
  const [playingUri, setPlayingUri] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const player = useAudioPlayer(playingUri ? { uri: playingUri } : null);
  const playerStatus = useAudioPlayerStatus(player);

  const activeEventRef = useRef<ActiveEvent | null>(null);
  const recordingStartMsRef = useRef<number>(0);
  const currentEventsRef = useRef<SoundEvent[]>([]);

  // 起動時に保存済みセッションを読み込み
  useEffect(() => {
    (async () => {
      try {
        const raw = await AsyncStorage.getItem(STORAGE_KEY);
        if (raw) {
          const parsed: SleepSession[] = JSON.parse(raw);
          setSessions(parsed);
          if (parsed.length > 0) {
            setSelectedSessionId(parsed[0].id);
            setPlayingUri(parsed[0].audioUri);
          }
        }
      } catch {
        // 読み込み失敗時は空のまま
      }
    })();
  }, []);

  const persistSessions = useCallback(async (next: SleepSession[]) => {
    setSessions(next);
    try {
      await AsyncStorage.setItem(STORAGE_KEY, JSON.stringify(next));
    } catch {
      setErrorMsg('履歴の保存に失敗しました');
    }
  }, []);

  // 録音中のみ画面スリープを防止し、スマホを伏せたときは近接センサーで自動消灯する
  useEffect(() => {
    if (recState.isRecording) {
      activateKeepAwakeAsync(KEEP_AWAKE_TAG).catch(() => {});
      setProximityScreenEnabled(true).catch(() => {});
    } else {
      deactivateKeepAwake(KEEP_AWAKE_TAG).catch(() => {});
      setProximityScreenEnabled(false).catch(() => {});
    }
    return () => {
      deactivateKeepAwake(KEEP_AWAKE_TAG).catch(() => {});
      setProximityScreenEnabled(false).catch(() => {});
    };
  }, [recState.isRecording]);

  // 録音中のリアルタイム音量監視
  useEffect(() => {
    if (!recState.isRecording) return;

    const now = Date.now();
    const currentDb = typeof recState.metering === 'number' ? recState.metering : -60;

    if (currentDb >= threshold) {
      if (!activeEventRef.current) {
        activeEventRef.current = { startMs: now, lastLoudMs: now, peakDb: currentDb };
      } else {
        activeEventRef.current.lastLoudMs = now;
        if (currentDb > activeEventRef.current.peakDb) {
          activeEventRef.current.peakDb = currentDb;
        }
      }
    } else if (activeEventRef.current) {
      if (now - activeEventRef.current.lastLoudMs >= SILENCE_GAP_MS) {
        const built = buildEvent(activeEventRef.current, recordingStartMsRef.current);
        activeEventRef.current = null;
        if (built) {
          const next = [built, ...currentEventsRef.current];
          currentEventsRef.current = next;
          setCurrentEvents(next);
        }
      }
    }
  }, [recState.isRecording, recState.metering, recState.durationMillis, threshold]);

  const toggleRecording = async () => {
    setErrorMsg(null);
    try {
      if (recState.isRecording) {
        await recorder.stop();
        await setAudioModeAsync({
          allowsRecording: false,
          playsInSilentMode: true,
          shouldPlayInBackground: false,
          allowsBackgroundRecording: false,
        });

        // 停止時点で進行中のイベントがあれば確定
        let finalEvents = [...currentEventsRef.current];
        if (activeEventRef.current) {
          const built = buildEvent(activeEventRef.current, recordingStartMsRef.current);
          activeEventRef.current = null;
          if (built) {
            finalEvents = [built, ...finalEvents];
            currentEventsRef.current = finalEvents;
            setCurrentEvents(finalEvents);
          }
        }

        const endedAtMs = Date.now();
        const startedAtMs = recordingStartMsRef.current || endedAtMs;
        const newSession: SleepSession = {
          id: `${startedAtMs}`,
          dateLabel: formatDate(startedAtMs),
          rangeLabel: `${formatHM(startedAtMs)}〜${formatHM(endedAtMs)}`,
          startedAtMs,
          endedAtMs,
          durationSec: Math.max(1, (endedAtMs - startedAtMs) / 1000),
          audioUri: recorder.uri ?? null,
          events: finalEvents,
        };

        const nextSessions = [newSession, ...sessions];
        await persistSessions(nextSessions);
        setSelectedSessionId(newSession.id);
        setPlayingUri(newSession.audioUri);
        return;
      }

      if (playerStatus.playing) {
        player.pause();
      }

      const { granted } = await requestRecordingPermissionsAsync();
      if (!granted) {
        Alert.alert('権限が必要です', '設定からマイクへのアクセスを許可してください。');
        return;
      }

      await setAudioModeAsync({
        allowsRecording: true,
        playsInSilentMode: true,
        shouldPlayInBackground: true,
        allowsBackgroundRecording: true,
      });

      currentEventsRef.current = [];
      setCurrentEvents([]);
      activeEventRef.current = null;

      await recorder.prepareToRecordAsync(RECORDING_OPTIONS);
      recordingStartMsRef.current = Date.now();
      recorder.record();
    } catch (e) {
      setErrorMsg(e instanceof Error ? e.message : '録音に失敗しました');
    }
  };

  const selectedSession = useMemo(
    () => sessions.find((s) => s.id === selectedSessionId) ?? sessions[0] ?? null,
    [sessions, selectedSessionId]
  );

  const hourlyBuckets = useMemo(
    () => (selectedSession ? buildHourlyBuckets(selectedSession) : []),
    [selectedSession]
  );
  const maxBucketCount = Math.max(1, ...hourlyBuckets.map((b) => b.count));

  const selectSession = (session: SleepSession) => {
    if (playerStatus.playing) player.pause();
    setSelectedSessionId(session.id);
    setPlayingUri(session.audioUri);
  };

  const deleteSession = (id: string) => {
    Alert.alert('記録を削除', 'この日の記録を削除しますか？', [
      { text: 'キャンセル', style: 'cancel' },
      {
        text: '削除',
        style: 'destructive',
        onPress: async () => {
          const next = sessions.filter((s) => s.id !== id);
          await persistSessions(next);
          if (selectedSessionId === id) {
            setSelectedSessionId(next[0]?.id ?? null);
            setPlayingUri(next[0]?.audioUri ?? null);
          }
        },
      },
    ]);
  };

  const togglePlayAll = async () => {
    if (!playingUri) return;
    if (playerStatus.playing) {
      player.pause();
      return;
    }
    if (
      playerStatus.didJustFinish ||
      (playerStatus.duration > 0 && playerStatus.currentTime >= playerStatus.duration - 0.2)
    ) {
      await player.seekTo(0);
    }
    player.play();
  };

  const playFromEvent = async (audioUri: string | null, offsetSec: number) => {
    if (!audioUri || recState.isRecording) return;
    if (playingUri !== audioUri) {
      setPlayingUri(audioUri);
    }
    await player.seekTo(Math.max(0, offsetSec - 1));
    player.play();
  };

  const db = typeof recState.metering === 'number' ? recState.metering : -60;
  const levelPercent = Math.max(0, Math.min(100, ((db + 60) / 60) * 100));
  const isLoud = recState.isRecording && db >= threshold;

  return (
    <SafeAreaView style={styles.safeArea}>
      <View style={styles.container}>
        {/* タブ切り替え */}
        <View style={styles.tabRow}>
          <Pressable
            style={[styles.tabBtn, tab === 'record' && styles.tabBtnActive]}
            onPress={() => setTab('record')}
          >
            <Text style={[styles.tabText, tab === 'record' && styles.tabTextActive]}>
              計測
            </Text>
          </Pressable>
          <Pressable
            style={[styles.tabBtn, tab === 'history' && styles.tabBtnActive]}
            onPress={() => setTab('history')}
          >
            <Text style={[styles.tabText, tab === 'history' && styles.tabTextActive]}>
              履歴・グラフ ({sessions.length})
            </Text>
          </Pressable>
        </View>

        {tab === 'record' ? (
          <>
            {/* サマリー */}
            <View style={styles.summaryRow}>
              <View style={styles.card}>
                <Text style={styles.cardLabel}>今回の検知</Text>
                <Text style={styles.cardValue}>{currentEvents.length} 回</Text>
              </View>
              <View style={styles.card}>
                <Text style={styles.cardLabel}>計測時間</Text>
                <Text style={styles.cardValue}>
                  {formatSec((recState.durationMillis ?? 0) / 1000)}
                </Text>
              </View>
            </View>

            {/* リアルタイム音量メーター */}
            <View style={styles.box}>
              <View style={styles.rowBetween}>
                <Text style={styles.dbText}>
                  {recState.isRecording ? `${db.toFixed(1)} dB` : '--.- dB'}
                </Text>
                <Text style={[styles.badge, isLoud ? styles.badgeLoud : styles.badgeQuiet]}>
                  {!recState.isRecording ? '停止中' : isLoud ? '検知中' : '静か'}
                </Text>
              </View>
              <View style={styles.meterTrack}>
                <View
                  style={[
                    styles.meterFill,
                    {
                      width: `${recState.isRecording ? levelPercent : 0}%`,
                      backgroundColor: isLoud ? '#ef4444' : '#22c55e',
                    },
                  ]}
                />
              </View>
            </View>

            {/* しきい値調整 */}
            <View style={[styles.box, styles.rowBetween]}>
              <Text style={styles.label}>しきい値: {threshold} dB</Text>
              <View style={styles.btnGroup}>
                <Pressable
                  style={styles.smallBtn}
                  onPress={() => setThreshold((v) => Math.max(-50, v - 5))}
                >
                  <Text style={styles.smallBtnText}>− 敏感</Text>
                </Pressable>
                <Pressable
                  style={styles.smallBtn}
                  onPress={() => setThreshold((v) => Math.min(-5, v + 5))}
                >
                  <Text style={styles.smallBtnText}>＋ 鈍感</Text>
                </Pressable>
              </View>
            </View>

            {errorMsg && <Text style={styles.error}>{errorMsg}</Text>}

            {/* 開始・停止ボタン */}
            <Pressable
              style={[
                styles.mainButton,
                recState.isRecording ? styles.stopButton : styles.startButton,
              ]}
              onPress={toggleRecording}
            >
              <Text style={styles.mainButtonText}>
                {recState.isRecording ? '計測を止めて保存' : '計測を始める'}
              </Text>
            </Pressable>

            {/* 今回の検知リスト */}
            <Text style={styles.sectionTitle}>今回の検知</Text>
            <FlatList
              data={currentEvents}
              keyExtractor={(item) => item.id}
              style={styles.list}
              ListEmptyComponent={
                <Text style={styles.emptyText}>
                  計測中にスマホを伏せると自動で画面が消灯します。{'\n'}
                  計測を止めると「履歴・グラフ」タブに自動保存されます。
                </Text>
              }
              renderItem={({ item }) => (
                <View style={styles.eventRow}>
                  <Text style={styles.eventTime}>{item.timeLabel}</Text>
                  <Text style={styles.eventMeta}>
                    {item.durationSec.toFixed(1)}秒 / {item.peakDb.toFixed(1)} dB
                  </Text>
                </View>
              )}
            />
          </>
        ) : (
          <ScrollView style={styles.list} contentContainerStyle={{ gap: 12, paddingBottom: 24 }}>
            {sessions.length === 0 ? (
              <Text style={styles.emptyText}>
                保存された記録がまだありません。「計測」タブで録音して保存してください。
              </Text>
            ) : (
              <>
                {/* 選択中セッションの時間帯グラフ */}
                {selectedSession && (
                  <View style={styles.box}>
                    <View style={styles.rowBetween}>
                      <Text style={styles.sectionTitle}>
                        {selectedSession.dateLabel} ({selectedSession.rangeLabel})
                      </Text>
                      <Text style={styles.highlightCount}>
                        計 {selectedSession.events.length} 回
                      </Text>
                    </View>

                    <ScrollView
                      horizontal
                      showsHorizontalScrollIndicator={false}
                      contentContainerStyle={styles.chartRow}
                    >
                      {hourlyBuckets.map((b) => {
                        const heightPct = (b.count / maxBucketCount) * 100;
                        return (
                          <View key={b.key} style={styles.barCol}>
                            <Text style={styles.barCount}>
                              {b.count > 0 ? b.count : ''}
                            </Text>
                            <View style={styles.barTrack}>
                              <View
                                style={[
                                  styles.barFill,
                                  { height: `${b.count > 0 ? Math.max(10, heightPct) : 0}%` },
                                ]}
                              />
                            </View>
                            <Text style={styles.barLabel}>{b.label}</Text>
                          </View>
                        );
                      })}
                    </ScrollView>

                    {/* 再生バー */}
                    {selectedSession.audioUri && (
                      <View style={styles.playerBox}>
                        <Pressable style={styles.playBtn} onPress={togglePlayAll}>
                          <Text style={styles.playBtnText}>
                            {playerStatus.playing ? '一時停止' : '全体を再生'}
                          </Text>
                        </Pressable>
                        <Text style={styles.playerTime}>
                          {formatSec(playerStatus.currentTime)} / {formatSec(playerStatus.duration)}
                        </Text>
                      </View>
                    )}

                    {/* その記録の検知イベント（タップで再生） */}
                    {selectedSession.events.length > 0 && (
                      <View style={{ gap: 6, marginTop: 6 }}>
                        <Text style={styles.subLabel}>検知一覧（タップで1秒前から再生）</Text>
                        {selectedSession.events.slice(0, 15).map((ev) => (
                          <Pressable
                            key={ev.id}
                            style={styles.subEventRow}
                            onPress={() => playFromEvent(selectedSession.audioUri, ev.offsetSec)}
                          >
                            <Text style={styles.eventTime}>{ev.timeLabel}</Text>
                            <Text style={styles.eventMeta}>
                              {ev.durationSec.toFixed(1)}秒 / {ev.peakDb.toFixed(1)} dB
                            </Text>
                          </Pressable>
                        ))}
                      </View>
                    )}
                  </View>
                )}

                {/* 日付ごとの保存リスト */}
                <Text style={styles.sectionTitle}>保存済みの記録</Text>
                {sessions.map((s) => {
                  const isSelected = selectedSession?.id === s.id;
                  return (
                    <Pressable
                      key={s.id}
                      style={[styles.sessionRow, isSelected && styles.sessionRowActive]}
                      onPress={() => selectSession(s)}
                    >
                      <View>
                        <Text style={styles.eventTime}>
                          {s.dateLabel}  {s.rangeLabel}
                        </Text>
                        <Text style={styles.eventMeta}>
                          検知 {s.events.length}回 / 計測 {formatSec(s.durationSec)}
                        </Text>
                      </View>
                      <Pressable onPress={() => deleteSession(s.id)} style={styles.delBtn}>
                        <Text style={styles.delBtnText}>削除</Text>
                      </Pressable>
                    </Pressable>
                  );
                })}
              </>
            )}
          </ScrollView>
        )}
      </View>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safeArea: { flex: 1, backgroundColor: '#111827' },
  container: { flex: 1, paddingHorizontal: 16, paddingTop: 10, gap: 10 },
  tabRow: {
    flexDirection: 'row',
    backgroundColor: '#1f2937',
    borderRadius: 10,
    padding: 4,
    gap: 4,
  },
  tabBtn: { flex: 1, paddingVertical: 8, borderRadius: 8, alignItems: 'center' },
  tabBtnActive: { backgroundColor: '#3b82f6' },
  tabText: { color: '#9ca3af', fontWeight: '600', fontSize: 14 },
  tabTextActive: { color: '#ffffff' },
  summaryRow: { flexDirection: 'row', gap: 10 },
  card: {
    flex: 1,
    backgroundColor: '#1f2937',
    borderRadius: 12,
    padding: 10,
    alignItems: 'center',
  },
  cardLabel: { fontSize: 12, color: '#9ca3af' },
  cardValue: {
    fontSize: 22,
    fontWeight: '700',
    color: '#ffffff',
    marginTop: 2,
    fontVariant: ['tabular-nums'],
  },
  box: { backgroundColor: '#1f2937', borderRadius: 12, padding: 12, gap: 8 },
  rowBetween: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  dbText: { fontSize: 20, fontWeight: '700', color: '#f9fafb', fontVariant: ['tabular-nums'] },
  badge: {
    fontSize: 12,
    fontWeight: '600',
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 999,
    overflow: 'hidden',
    color: '#ffffff',
  },
  badgeLoud: { backgroundColor: '#ef4444' },
  badgeQuiet: { backgroundColor: '#374151' },
  meterTrack: {
    width: '100%',
    height: 14,
    backgroundColor: '#374151',
    borderRadius: 7,
    overflow: 'hidden',
  },
  meterFill: { height: '100%', borderRadius: 7 },
  label: { fontSize: 14, color: '#e5e7eb', fontWeight: '600' },
  btnGroup: { flexDirection: 'row', gap: 8 },
  smallBtn: { backgroundColor: '#374151', paddingHorizontal: 12, paddingVertical: 6, borderRadius: 8 },
  smallBtnText: { color: '#ffffff', fontSize: 13, fontWeight: '600' },
  error: { fontSize: 13, color: '#f87171', textAlign: 'center' },
  mainButton: { paddingVertical: 14, borderRadius: 12, alignItems: 'center' },
  startButton: { backgroundColor: '#3b82f6' },
  stopButton: { backgroundColor: '#ef4444' },
  mainButtonText: { color: '#ffffff', fontSize: 17, fontWeight: '700' },
  sectionTitle: { fontSize: 15, fontWeight: '700', color: '#e5e7eb' },
  highlightCount: { fontSize: 15, fontWeight: '700', color: '#60a5fa' },
  list: { flex: 1 },
  emptyText: { color: '#6b7280', fontSize: 13, textAlign: 'center', marginTop: 20 },
  eventRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    backgroundColor: '#1f2937',
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderRadius: 10,
    marginBottom: 8,
  },
  subEventRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    backgroundColor: '#111827',
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 8,
  },
  eventTime: { fontSize: 14, fontWeight: '700', color: '#ffffff', fontVariant: ['tabular-nums'] },
  eventMeta: { fontSize: 12, color: '#d1d5db', fontVariant: ['tabular-nums'] },
  chartRow: { flexDirection: 'row', alignItems: 'flex-end', gap: 10, paddingVertical: 6 },
  barCol: { alignItems: 'center', width: 38, gap: 4 },
  barCount: { fontSize: 11, color: '#93c5fd', height: 14, fontWeight: '700' },
  barTrack: {
    width: 22,
    height: 100,
    backgroundColor: '#374151',
    borderRadius: 6,
    justifyContent: 'flex-end',
    overflow: 'hidden',
  },
  barFill: { width: '100%', backgroundColor: '#3b82f6', borderRadius: 6 },
  barLabel: { fontSize: 11, color: '#9ca3af' },
  playerBox: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    backgroundColor: '#1e3a8a',
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 8,
  },
  playBtn: { backgroundColor: '#3b82f6', paddingHorizontal: 14, paddingVertical: 6, borderRadius: 8 },
  playBtnText: { color: '#ffffff', fontSize: 13, fontWeight: '700' },
  playerTime: { color: '#e0e7ff', fontSize: 14, fontWeight: '600', fontVariant: ['tabular-nums'] },
  subLabel: { fontSize: 12, color: '#9ca3af', marginBottom: 2 },
  sessionRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    backgroundColor: '#1f2937',
    padding: 12,
    borderRadius: 10,
    borderWidth: 1.5,
    borderColor: 'transparent',
  },
  sessionRowActive: { borderColor: '#3b82f6' },
  delBtn: { backgroundColor: '#374151', paddingHorizontal: 10, paddingVertical: 6, borderRadius: 6 },
  delBtnText: { color: '#fca5a5', fontSize: 12, fontWeight: '600' },
});