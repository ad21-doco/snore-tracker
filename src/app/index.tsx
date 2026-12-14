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
  analyzeAudioFile,
  ClassifiedSoundSegment,
  isSoundClassifierAvailable,
} from '../../modules/sound-classifier';
import {
  ActivityIndicator,
  Alert,
  FlatList,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import {
  deleteRecordingFile,
  persistRecordingFile,
  recordingFileExists,
  resolveRecordingUri,
} from '../utils/recording-storage';

const STORAGE_KEY = 'snore_tracker_sessions_v1';
const KEEP_AWAKE_TAG = 'snore-tracker-recording';

const RECORDING_OPTIONS = {
  ...RecordingPresets.LOW_QUALITY,
  isMeteringEnabled: true,
};

type SoundCategory = 'snore' | 'voice' | 'sound';
type CategoryFilter = 'all' | 'snore' | 'voice';

type SoundEvent = {
  id: string;
  timestampMs: number;
  timeLabel: string;
  offsetSec: number;
  durationSec: number;
  peakDb: number;
  category?: SoundCategory;
  confidence?: number;
  rawLabel?: string;
};

type SleepSession = {
  id: string;
  dateLabel: string; // 例: 2026/12/12
  rangeLabel: string; // 例: 23:15〜06:30
  startedAtMs: number;
  endedAtMs: number;
  durationSec: number;
  audioUri: string | null;
  audioFileName?: string | null;
  events: SoundEvent[];
  analyzed?: boolean;
  rawEventCount?: number;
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
    category: 'sound',
  };
}

function buildClassifiedEvents(
  segments: ClassifiedSoundSegment[],
  startedAtMs: number
): SoundEvent[] {
  return segments.map((seg, idx) => {
    const timestampMs = Math.round(startedAtMs + seg.offsetSec * 1000);
    return {
      id: `ai-${timestampMs}-${idx}`,
      timestampMs,
      timeLabel: formatHMS(timestampMs),
      offsetSec: Math.max(0, seg.offsetSec),
      durationSec: Math.max(0.5, seg.durationSec),
      peakDb: 0,
      category: seg.category,
      confidence: seg.confidence,
      rawLabel: seg.rawLabel,
    };
  });
}

function categoryLabel(cat?: SoundCategory): string {
  if (cat === 'snore') return 'いびき';
  if (cat === 'voice') return '声・有声音';
  return '音量';
}

/** セッションの開始〜終了時刻（最低6時間分）の1時間ごとカウントを集計 */
function buildHourlyBuckets(session: SleepSession, events: SoundEvent[]) {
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
    return {
      key: `${slotMs}`,
      label: `${hour}時`,
      startMs: slotMs,
      endMs: slotMs + 3600000,
      count: 0,
    };
  });

  for (const ev of events) {
    const idx = Math.floor((ev.timestampMs - startHourMs) / 3600000);
    if (idx >= 0 && idx < buckets.length) {
      buckets[idx].count += 1;
    }
  }
  return buckets;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function normalizeCategory(value: unknown): SoundCategory {
  if (value === 'snore' || value === 'voice' || value === 'sound') {
    return value;
  }
  return 'sound';
}

/** AsyncStorage から読み込んだ保存データを検証・正規化し、破損データによるクラッシュを防ぐ */
function sanitizeLoadedSessions(raw: unknown): SleepSession[] {
  if (!Array.isArray(raw)) return [];

  const result: SleepSession[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const id = typeof item.id === 'string' && item.id.length > 0 ? item.id : null;
    const startedAtMs =
      typeof item.startedAtMs === 'number' && Number.isFinite(item.startedAtMs)
        ? item.startedAtMs
        : null;
    const endedAtMs =
      typeof item.endedAtMs === 'number' && Number.isFinite(item.endedAtMs)
        ? item.endedAtMs
        : null;
    if (!id || startedAtMs === null || endedAtMs === null) continue;

    const audioFileName =
      typeof item.audioFileName === 'string' && item.audioFileName.length > 0
        ? item.audioFileName
        : null;
    const rawAudioUri =
      typeof item.audioUri === 'string' && item.audioUri.length > 0 ? item.audioUri : null;
    const resolvedUri = resolveRecordingUri({ audioFileName, audioUri: rawAudioUri });

    const events: SoundEvent[] = [];
    if (Array.isArray(item.events)) {
      for (const ev of item.events) {
        if (!isRecord(ev)) continue;
        const evId = typeof ev.id === 'string' && ev.id.length > 0 ? ev.id : null;
        const timestampMs =
          typeof ev.timestampMs === 'number' && Number.isFinite(ev.timestampMs)
            ? ev.timestampMs
            : null;
        if (!evId || timestampMs === null) continue;

        const offsetSec =
          typeof ev.offsetSec === 'number' && Number.isFinite(ev.offsetSec)
            ? Math.max(0, ev.offsetSec)
            : Math.max(0, (timestampMs - startedAtMs) / 1000);
        const durationSec =
          typeof ev.durationSec === 'number' && Number.isFinite(ev.durationSec)
            ? Math.max(0.1, ev.durationSec)
            : 0.5;
        const peakDb =
          typeof ev.peakDb === 'number' && Number.isFinite(ev.peakDb) ? ev.peakDb : 0;
        const confidence =
          typeof ev.confidence === 'number' && Number.isFinite(ev.confidence)
            ? ev.confidence
            : undefined;
        const rawLabel = typeof ev.rawLabel === 'string' ? ev.rawLabel : undefined;

        events.push({
          id: evId,
          timestampMs,
          timeLabel:
            typeof ev.timeLabel === 'string' && ev.timeLabel.length > 0
              ? ev.timeLabel
              : formatHMS(timestampMs),
          offsetSec,
          durationSec,
          peakDb,
          category: normalizeCategory(ev.category),
          ...(confidence !== undefined ? { confidence } : {}),
          ...(rawLabel !== undefined ? { rawLabel } : {}),
        });
      }
    }

    const durationSec =
      typeof item.durationSec === 'number' && Number.isFinite(item.durationSec)
        ? Math.max(1, item.durationSec)
        : Math.max(1, (endedAtMs - startedAtMs) / 1000);

    result.push({
      id,
      dateLabel:
        typeof item.dateLabel === 'string' && item.dateLabel.length > 0
          ? item.dateLabel
          : formatDate(startedAtMs),
      rangeLabel:
        typeof item.rangeLabel === 'string' && item.rangeLabel.length > 0
          ? item.rangeLabel
          : `${formatHM(startedAtMs)}〜${formatHM(endedAtMs)}`,
      startedAtMs,
      endedAtMs,
      durationSec,
      audioUri: resolvedUri,
      audioFileName,
      events,
      analyzed: typeof item.analyzed === 'boolean' ? item.analyzed : false,
      rawEventCount:
        typeof item.rawEventCount === 'number' && Number.isFinite(item.rawEventCount)
          ? item.rawEventCount
          : events.length,
    });
  }

  return result;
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
  const [analyzingSessionId, setAnalyzingSessionId] = useState<string | null>(null);
  const [categoryFilter, setCategoryFilter] = useState<CategoryFilter>('all');
  const [isTogglingRecording, setIsTogglingRecording] = useState(false);
  const [visibleEventLimit, setVisibleEventLimit] = useState(50);
  const [selectedBucketKey, setSelectedBucketKey] = useState<string | null>(null);

  const soundClassifierAvailable = isSoundClassifierAvailable();

  const player = useAudioPlayer(playingUri ? { uri: playingUri } : null);
  const playerStatus = useAudioPlayerStatus(player);

  const activeEventRef = useRef<ActiveEvent | null>(null);
  const recordingStartMsRef = useRef<number>(0);
  const currentEventsRef = useRef<SoundEvent[]>([]);
  const sessionsRef = useRef<SleepSession[]>([]);
  const selectedSessionIdRef = useRef<string | null>(null);
  const isTogglingRecordingRef = useRef(false);
  const pendingSeekRef = useRef<{ uri: string; sec: number } | null>(null);

  useEffect(() => {
    selectedSessionIdRef.current = selectedSessionId;
  }, [selectedSessionId]);

  // 起動時に保存済みセッションを読み込み
  useEffect(() => {
    (async () => {
      try {
        const raw = await AsyncStorage.getItem(STORAGE_KEY);
        if (raw) {
          const parsed = sanitizeLoadedSessions(JSON.parse(raw));
          sessionsRef.current = parsed;
          setSessions(parsed);
          if (parsed.length > 0) {
            selectedSessionIdRef.current = parsed[0].id;
            setSelectedSessionId(parsed[0].id);
            setPlayingUri(resolveRecordingUri(parsed[0]));
          }
        }
      } catch {
        // 読み込み失敗時は空のまま
      }
    })();
  }, []);

  const persistSessions = useCallback(async (next: SleepSession[]) => {
    sessionsRef.current = next;
    setSessions(next);
    try {
      await AsyncStorage.setItem(STORAGE_KEY, JSON.stringify(next));
    } catch {
      setErrorMsg('履歴の保存に失敗しました');
    }
  }, []);

  const analyzeSessionAudio = useCallback(
    async (session: SleepSession) => {
      if (!soundClassifierAvailable) return;
      const resolvedUri = resolveRecordingUri(session);
      if (!resolvedUri || !recordingFileExists(resolvedUri)) {
        setErrorMsg('録音ファイルが見つかりません');
        return;
      }
      setAnalyzingSessionId(session.id);
      setErrorMsg(null);
      try {
        const segments = await analyzeAudioFile(resolvedUri);
        if (segments === null) return;
        // 解析完了前にセッションが削除されていた場合は上書きしない
        if (!sessionsRef.current.some((s) => s.id === session.id)) return;

        const classifiedEvents = buildClassifiedEvents(segments, session.startedAtMs);
        const updatedSessions = sessionsRef.current.map((s) =>
          s.id === session.id
            ? {
                ...s,
                audioUri: resolvedUri,
                events: classifiedEvents,
                analyzed: true,
                rawEventCount: s.rawEventCount ?? s.events.length,
              }
            : s
        );
        await persistSessions(updatedSessions);
      } catch (e) {
        setErrorMsg(
          e instanceof Error
            ? `音声解析に失敗しました: ${e.message}`
            : '音声解析に失敗しました'
        );
      } finally {
        setAnalyzingSessionId(null);
      }
    },
    [persistSessions, soundClassifierAvailable]
  );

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
    if (isTogglingRecordingRef.current) return;
    isTogglingRecordingRef.current = true;
    setIsTogglingRecording(true);
    setErrorMsg(null);
    let audioModeActivated = false;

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
        const sessionId = `${startedAtMs}`;
        const persisted = await persistRecordingFile(recorder.uri ?? null, sessionId);

        const newSession: SleepSession = {
          id: sessionId,
          dateLabel: formatDate(startedAtMs),
          rangeLabel: `${formatHM(startedAtMs)}〜${formatHM(endedAtMs)}`,
          startedAtMs,
          endedAtMs,
          durationSec: Math.max(1, (endedAtMs - startedAtMs) / 1000),
          audioUri: persisted.audioUri,
          audioFileName: persisted.audioFileName,
          events: finalEvents,
          analyzed: false,
          rawEventCount: finalEvents.length,
        };

        const nextSessions = [newSession, ...sessionsRef.current];
        await persistSessions(nextSessions);
        pendingSeekRef.current = null;
        selectedSessionIdRef.current = newSession.id;
        setSelectedSessionId(newSession.id);
        setPlayingUri(newSession.audioUri);
        setCategoryFilter('all');
        setSelectedBucketKey(null);
        setVisibleEventLimit(50);

        if (soundClassifierAvailable && newSession.audioUri) {
          void analyzeSessionAudio(newSession);
        }
        return;
      }

      if (playerStatus.playing) {
        try {
          player.pause();
        } catch {
          // 再生停止失敗は無視して録音開始へ進む
        }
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
      audioModeActivated = true;

      currentEventsRef.current = [];
      setCurrentEvents([]);
      activeEventRef.current = null;

      await recorder.prepareToRecordAsync(RECORDING_OPTIONS);
      recordingStartMsRef.current = Date.now();
      recorder.record();
    } catch (e) {
      if (audioModeActivated) {
        await setAudioModeAsync({
          allowsRecording: false,
          playsInSilentMode: true,
          shouldPlayInBackground: false,
          allowsBackgroundRecording: false,
        }).catch(() => {});
      }
      setErrorMsg(e instanceof Error ? e.message : '録音に失敗しました');
    } finally {
      isTogglingRecordingRef.current = false;
      setIsTogglingRecording(false);
    }
  };

  const selectedSession = useMemo(
    () => sessions.find((s) => s.id === selectedSessionId) ?? sessions[0] ?? null,
    [sessions, selectedSessionId]
  );

  const selectedSnoreCount = useMemo(
    () => selectedSession?.events.filter((e) => e.category === 'snore').length ?? 0,
    [selectedSession]
  );
  const selectedVoiceCount = useMemo(
    () => selectedSession?.events.filter((e) => e.category === 'voice').length ?? 0,
    [selectedSession]
  );

  const filteredEvents = useMemo(() => {
    if (!selectedSession) return [];
    const base =
      !selectedSession.analyzed || categoryFilter === 'all'
        ? selectedSession.events
        : selectedSession.events.filter((e) => e.category === categoryFilter);
    // 未解析・解析済みにかかわらず履歴画面では時系列順（昇順）に統一
    return [...base].sort((a, b) => a.timestampMs - b.timestampMs);
  }, [selectedSession, categoryFilter]);

  const hourlyBuckets = useMemo(
    () => (selectedSession ? buildHourlyBuckets(selectedSession, filteredEvents) : []),
    [selectedSession, filteredEvents]
  );
  const maxBucketCount = Math.max(1, ...hourlyBuckets.map((b) => b.count));

  const selectedBucket = useMemo(
    () => hourlyBuckets.find((b) => b.key === selectedBucketKey) ?? null,
    [hourlyBuckets, selectedBucketKey]
  );

  const displayedEvents = useMemo(() => {
    if (!selectedBucket) return filteredEvents;
    return filteredEvents.filter(
      (ev) => ev.timestampMs >= selectedBucket.startMs && ev.timestampMs < selectedBucket.endMs
    );
  }, [filteredEvents, selectedBucket]);

  const barColor =
    categoryFilter === 'snore'
      ? '#ef4444'
      : categoryFilter === 'voice'
        ? '#f59e0b'
        : '#3b82f6';

  // ソース切替後のロード完了を待ってから保留中のシーク・再生を実行する
  useEffect(() => {
    const pending = pendingSeekRef.current;
    if (!pending || pending.uri !== playingUri || !playerStatus.isLoaded) return;
    pendingSeekRef.current = null;
    (async () => {
      try {
        await player.seekTo(pending.sec);
        player.play();
      } catch {
        setErrorMsg('音声の再生に失敗しました');
      }
    })();
  }, [playingUri, player, playerStatus.isLoaded]);

  const selectSession = (session: SleepSession) => {
    try {
      if (playerStatus.playing) player.pause();
    } catch {
      // 再生停止時の例外は無視
    }
    pendingSeekRef.current = null;
    selectedSessionIdRef.current = session.id;
    setSelectedSessionId(session.id);
    setPlayingUri(resolveRecordingUri(session));
    setCategoryFilter('all');
    setSelectedBucketKey(null);
    setVisibleEventLimit(50);
  };

  const deleteSession = (id: string) => {
    Alert.alert('記録を削除', 'この日の記録と録音データを削除しますか？', [
      { text: 'キャンセル', style: 'cancel' },
      {
        text: '削除',
        style: 'destructive',
        onPress: async () => {
          const target = sessionsRef.current.find((s) => s.id === id);
          if (selectedSessionIdRef.current === id) {
            try {
              if (playerStatus.playing) player.pause();
            } catch {
              // 再生停止時の例外は無視
            }
            pendingSeekRef.current = null;
          }
          if (target) {
            deleteRecordingFile(target);
          }

          const next = sessionsRef.current.filter((s) => s.id !== id);
          await persistSessions(next);
          if (selectedSessionIdRef.current === id) {
            const nextSelected = next[0] ?? null;
            selectedSessionIdRef.current = nextSelected?.id ?? null;
            setSelectedSessionId(nextSelected?.id ?? null);
            setPlayingUri(nextSelected ? resolveRecordingUri(nextSelected) : null);
            setCategoryFilter('all');
            setSelectedBucketKey(null);
            setVisibleEventLimit(50);
          }
        },
      },
    ]);
  };

  const togglePlayAll = async () => {
    if (!playingUri) return;
    if (!recordingFileExists(playingUri)) {
      setErrorMsg('録音ファイルが見つかりません');
      return;
    }
    setErrorMsg(null);
    try {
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
    } catch {
      setErrorMsg('音声の再生に失敗しました');
    }
  };

  const playFromEvent = async (audioUri: string | null, offsetSec: number) => {
    if (!audioUri || recState.isRecording) return;
    if (!recordingFileExists(audioUri)) {
      setErrorMsg('録音ファイルが見つかりません');
      return;
    }
    setErrorMsg(null);
    const targetSec = Math.max(0, offsetSec - 1);
    if (playingUri !== audioUri || !playerStatus.isLoaded) {
      pendingSeekRef.current = { uri: audioUri, sec: targetSec };
      if (playingUri !== audioUri) {
        setPlayingUri(audioUri);
      }
      return;
    }
    try {
      await player.seekTo(targetSec);
      player.play();
    } catch {
      setErrorMsg('音声の再生に失敗しました');
    }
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

            {analyzingSessionId !== null && (
              <View style={styles.analyzingBanner}>
                <ActivityIndicator size="small" color="#93c5fd" />
                <Text style={styles.analyzingText}>AIでいびき・有声音を解析中...</Text>
              </View>
            )}

            {errorMsg && <Text style={styles.error}>{errorMsg}</Text>}

            {/* 開始・停止ボタン */}
            <Pressable
              style={[
                styles.mainButton,
                recState.isRecording ? styles.stopButton : styles.startButton,
                (isTogglingRecording ||
                  (analyzingSessionId !== null && !recState.isRecording)) &&
                  styles.disabledButton,
              ]}
              disabled={
                isTogglingRecording ||
                (analyzingSessionId !== null && !recState.isRecording)
              }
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
                  計測を止めると自動保存され、iOS実機ではいびき・有声音を自動分類します。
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
                        計 {filteredEvents.length} 回
                      </Text>
                    </View>

                    {analyzingSessionId === selectedSession.id && (
                      <View style={styles.analyzingBanner}>
                        <ActivityIndicator size="small" color="#93c5fd" />
                        <Text style={styles.analyzingText}>AIでいびき・有声音を解析中...</Text>
                      </View>
                    )}

                    {selectedSession.analyzed && (
                      <>
                        <Text style={styles.aiSummaryText}>
                          AI分類済: いびき {selectedSnoreCount}回 / 声・有声音 {selectedVoiceCount}回
                        </Text>
                        <View style={styles.filterRow}>
                          {(
                            [
                              { key: 'all', label: `すべて (${selectedSession.events.length})` },
                              { key: 'snore', label: `いびき (${selectedSnoreCount})` },
                              { key: 'voice', label: `声・有声音 (${selectedVoiceCount})` },
                            ] as const
                          ).map((opt) => (
                            <Pressable
                              key={opt.key}
                              style={[
                                styles.filterBtn,
                                categoryFilter === opt.key && styles.filterBtnActive,
                              ]}
                              onPress={() => {
                                setCategoryFilter(opt.key);
                                setVisibleEventLimit(50);
                              }}
                            >
                              <Text
                                style={[
                                  styles.filterText,
                                  categoryFilter === opt.key && styles.filterTextActive,
                                ]}
                              >
                                {opt.label}
                              </Text>
                            </Pressable>
                          ))}
                        </View>
                      </>
                    )}

                    <ScrollView
                      horizontal
                      showsHorizontalScrollIndicator={false}
                      contentContainerStyle={styles.chartRow}
                    >
                      {hourlyBuckets.map((b) => {
                        const heightPct = (b.count / maxBucketCount) * 100;
                        const isSelected = selectedBucket?.key === b.key;
                        const isDimmed = selectedBucket !== null && !isSelected;
                        return (
                          <Pressable
                            key={b.key}
                            style={[
                              styles.barCol,
                              isSelected && styles.barColSelected,
                              isDimmed && styles.barColDimmed,
                            ]}
                            onPress={() => {
                              setSelectedBucketKey((prev) => (prev === b.key ? null : b.key));
                              setVisibleEventLimit(50);
                            }}
                          >
                            <Text style={[styles.barCount, isSelected && styles.barCountSelected]}>
                              {b.count > 0 ? b.count : ''}
                            </Text>
                            <View style={styles.barTrack}>
                              <View
                                style={[
                                  styles.barFill,
                                  {
                                    height: `${b.count > 0 ? Math.max(10, heightPct) : 0}%`,
                                    backgroundColor: barColor,
                                  },
                                ]}
                              />
                            </View>
                            <Text style={[styles.barLabel, isSelected && styles.barLabelSelected]}>
                              {b.label}
                            </Text>
                          </Pressable>
                        );
                      })}
                    </ScrollView>

                    <View style={styles.chartHintRow}>
                      {selectedBucket ? (
                        <>
                          <Text style={styles.chartHintText}>
                            {selectedBucket.label}台を表示中（{displayedEvents.length}件）
                          </Text>
                          <Pressable
                            style={styles.clearHourBtn}
                            onPress={() => {
                              setSelectedBucketKey(null);
                              setVisibleEventLimit(50);
                            }}
                          >
                            <Text style={styles.clearHourBtnText}>すべて表示</Text>
                          </Pressable>
                        </>
                      ) : (
                        <Text style={styles.chartHintText}>
                          棒グラフをタップすると時間帯で絞り込めます
                        </Text>
                      )}
                    </View>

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
                        {soundClassifierAvailable && (
                          <Pressable
                            style={[
                              styles.reanalyzeBtn,
                              analyzingSessionId !== null && styles.disabledButton,
                            ]}
                            disabled={analyzingSessionId !== null}
                            onPress={() => void analyzeSessionAudio(selectedSession)}
                          >
                            <Text style={styles.reanalyzeBtnText}>
                              {analyzingSessionId === selectedSession.id
                                ? '解析中...'
                                : selectedSession.analyzed
                                  ? 'AI再解析'
                                  : 'AI解析'}
                            </Text>
                          </Pressable>
                        )}
                      </View>
                    )}

                    {/* その記録の検知イベント（タップで再生） */}
                    {displayedEvents.length > 0 ? (
                      <View style={{ gap: 6, marginTop: 6 }}>
                        <Text style={styles.subLabel}>
                          {selectedBucket
                            ? `${selectedBucket.label}台の検知一覧（タップで1秒前から再生・${displayedEvents.length} 件）`
                            : `検知一覧（タップで1秒前から再生・全 ${displayedEvents.length} 件）`}
                        </Text>
                        {displayedEvents.slice(0, visibleEventLimit).map((ev) => (
                          <Pressable
                            key={ev.id}
                            style={styles.subEventRow}
                            onPress={() =>
                              playFromEvent(resolveRecordingUri(selectedSession), ev.offsetSec)
                            }
                          >
                            <View style={styles.eventLeft}>
                              <View
                                style={[
                                  styles.catBadge,
                                  ev.category === 'snore'
                                    ? styles.catSnore
                                    : ev.category === 'voice'
                                      ? styles.catVoice
                                      : styles.catSound,
                                ]}
                              >
                                <Text style={styles.catBadgeText}>
                                  {categoryLabel(ev.category)}
                                </Text>
                              </View>
                              <Text style={styles.eventTime}>{ev.timeLabel}</Text>
                            </View>
                            <Text style={styles.eventMeta}>
                              {ev.confidence != null
                                ? `${ev.durationSec.toFixed(1)}秒 / 信頼度 ${Math.round(ev.confidence * 100)}%`
                                : `${ev.durationSec.toFixed(1)}秒 / ${ev.peakDb.toFixed(1)} dB`}
                            </Text>
                          </Pressable>
                        ))}
                        {displayedEvents.length > visibleEventLimit && (
                          <Pressable
                            style={styles.loadMoreBtn}
                            onPress={() => setVisibleEventLimit((n) => n + 50)}
                          >
                            <Text style={styles.loadMoreBtnText}>
                              さらに表示（残り {displayedEvents.length - visibleEventLimit} 件）
                            </Text>
                          </Pressable>
                        )}
                      </View>
                    ) : selectedBucket ? (
                      <Text style={styles.emptyText}>
                        {selectedBucket.label}台の検知はありません。
                      </Text>
                    ) : (
                      selectedSession.analyzed && (
                        <Text style={styles.emptyText}>
                          該当するいびき・有声音は検出されませんでした。
                        </Text>
                      )
                    )}
                  </View>
                )}

                {/* 日付ごとの保存リスト */}
                <Text style={styles.sectionTitle}>保存済みの記録</Text>
                {sessions.map((s) => {
                  const isSelected = selectedSession?.id === s.id;
                  const snoreCnt = s.events.filter((e) => e.category === 'snore').length;
                  const voiceCnt = s.events.filter((e) => e.category === 'voice').length;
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
                          {s.analyzed
                            ? `いびき ${snoreCnt}回 / 声 ${voiceCnt}回 / 計測 ${formatSec(s.durationSec)}`
                            : `検知 ${s.events.length}回 / 計測 ${formatSec(s.durationSec)}`}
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
  barCol: {
    alignItems: 'center',
    width: 40,
    gap: 4,
    paddingVertical: 4,
    borderRadius: 8,
    borderWidth: 1.5,
    borderColor: 'transparent',
  },
  barColSelected: {
    backgroundColor: '#1e3a8a',
    borderColor: '#60a5fa',
  },
  barColDimmed: { opacity: 0.45 },
  barCount: { fontSize: 11, color: '#93c5fd', height: 14, fontWeight: '700' },
  barCountSelected: { color: '#ffffff' },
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
  barLabelSelected: { color: '#ffffff', fontWeight: '700' },
  chartHintRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    minHeight: 24,
  },
  chartHintText: { fontSize: 12, color: '#9ca3af' },
  clearHourBtn: {
    backgroundColor: '#374151',
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 6,
  },
  clearHourBtnText: { color: '#e5e7eb', fontSize: 11, fontWeight: '600' },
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
  analyzingBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    backgroundColor: '#1e3a8a',
    paddingVertical: 8,
    paddingHorizontal: 12,
    borderRadius: 10,
  },
  analyzingText: { color: '#dbeafe', fontSize: 13, fontWeight: '600' },
  disabledButton: { opacity: 0.5 },
  aiSummaryText: { fontSize: 12, color: '#93c5fd', fontWeight: '600' },
  filterRow: { flexDirection: 'row', gap: 6 },
  filterBtn: {
    flex: 1,
    backgroundColor: '#374151',
    paddingVertical: 6,
    borderRadius: 8,
    alignItems: 'center',
  },
  filterBtnActive: { backgroundColor: '#3b82f6' },
  filterText: { color: '#d1d5db', fontSize: 11, fontWeight: '600' },
  filterTextActive: { color: '#ffffff' },
  reanalyzeBtn: {
    backgroundColor: '#1d4ed8',
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 8,
  },
  reanalyzeBtnText: { color: '#ffffff', fontSize: 12, fontWeight: '700' },
  eventLeft: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  catBadge: { paddingHorizontal: 7, paddingVertical: 2, borderRadius: 6 },
  catSnore: { backgroundColor: '#ef4444' },
  catVoice: { backgroundColor: '#d97706' },
  catSound: { backgroundColor: '#4b5563' },
  catBadgeText: { color: '#ffffff', fontSize: 11, fontWeight: '700' },
  loadMoreBtn: {
    backgroundColor: '#374151',
    paddingVertical: 10,
    borderRadius: 8,
    alignItems: 'center',
    marginTop: 4,
  },
  loadMoreBtnText: { color: '#e5e7eb', fontSize: 13, fontWeight: '600' },
});