import { useCallback, useEffect, useRef, useState } from 'react';
import { useLocation } from 'react-router-dom';
import {
  Play,
  Pause,
  SkipBack,
  SkipForward,
  Shuffle,
  Repeat,
  Repeat1,
  Volume2,
  Volume1,
  VolumeX,
  ChevronUp,
  ChevronDown,
  ListMusic,
  AlertCircle,
  Activity,
} from 'lucide-react';
import { usePlayerStore } from '@/store/playerStore';
import { shouldAutoSkipUnattended, autoSkipDelayMs, isPermanentMediaError } from '@/lib/unattendedRecovery';
import {
  resolveStallAction, isEscalation, verifyHardReset, decideReconnectReset, HARD_RESET_VERIFY_MS,
  FROZEN_REPORT_MIN_INTERVAL_MS, explainStallGate, NUDGE_AFTER_MS,
  isPlaybackStateDesync, shouldStopOnLoadFailure, type StallAction,
} from '@/lib/stallWatchdog';
import {
  isMeaningfulProgress, advanceProgressAnchor, countsAsPlayback, type ProgressAnchor,
} from '@/lib/mediaProgress';
import { notePlayerRuntimeAlive } from '@/lib/recoveryControlPlane';
import {
  initFlightRecorder, setFlightContextProvider, resetFlightRecorder, ensurePlayerInstanceId,
  recordFlightEvent, recordPauseRequest, observePlay, attachMediaEventRecorder, tryBuildFlush,
  getPlayerInstanceId,
} from '@/lib/playbackFlightRecorder';
import { disposeAudioElement, registerHardRecovery } from '@/lib/hardRecovery';
import { isIOSVolumeLocked } from '@/lib/iosAudio';
import { useAuthStore } from '@/store/authStore';
import { useBusinessStore } from '@/store/businessStore';
import { useModalA11y } from '@/hooks/useModalA11y';
import { usePlaybackSettingsStore } from '@/store/playbackSettingsStore';
import { useAudioSinkGuardian } from '@/hooks/useAudioSinkGuardian';
import { useAudioLongRunDiagnostics } from '@/hooks/useAudioLongRunDiagnostics';
import { useAudioRecoveryManager, type RecoveryReason } from '@/hooks/useAudioRecoveryManager';
import { useAudioLifecycleAudit } from '@/hooks/useAudioLifecycleAudit';
import { useAudioSessionState, type AudioSessionState } from '@/hooks/useAudioSessionState';
import { useAudioInvalidStateGuard } from '@/hooks/useAudioInvalidStateGuard';
import { useAudioBurnInCertification, type BurnInSummary } from '@/hooks/useAudioBurnInCertification';
import { AudioDiagnosticsDashboard } from '@/components/player/AudioDiagnosticsDashboard';
import { usePlaybackHealthStore } from '@/store/playbackHealthStore';
import { noteAudioProgress } from '@/lib/clientLiveness';
import {
  classifyAudioFreeze, freezeNeedsRecovery, requiresTimerDetection,
  type AudioFreezeKind,
} from '@/lib/frozenAudioState';
import { useAudioOutputStore } from '@/store/audioOutputStore';
import { getAudioObjectId } from '@/lib/audioOutput';
import { audioDebugWarn } from '@/lib/audioDebug';
import { formatTime } from '@/lib/format';
import { isPlayableUrl } from '@/lib/audio';
import { gradientStyle } from '@/lib/cover';
import { trackStream, recordPlaylistQualifiedView, getAnonymousId } from '@/lib/analytics';
import { safeRecordStreamV2, safeHeartbeatV2 } from '@/lib/streamingV2Api';
import { logPlaybackEventV2 } from '@/lib/playbackEventsV2';
import { captureBusinessError } from '@/lib/sentry';
import { publishPlayerDiagState } from '@/lib/volumeTrace';
import { useMeasuredCssVar } from '@/hooks/useMeasuredCssVar';
import {
  markTrackFailed, isTrackFailed, clearTrackFailure, pruneFailedTracks, failedTrackCount,
  recordFailureSkip, failureSkipCount, BLOCK_AFTER_SKIPS,
} from '@/lib/failedTracks';
import { logPlaybackDiag, isBenignPlayRejection, breadcrumb, safeUrlId } from '@/lib/playbackDiag';
import { perfMark, meta as perfMeta, perfFlush } from '@/lib/perfPlayback';
import {
  pushRecentlyPlayed,
  saveContinueListening,
  clearContinueListening,
} from '@/lib/libraryApi';
import { recommendSimilarTracks } from '@/lib/recommendationApi';
import { recordTrackSkip, recordBusinessEarlySkip, type SkipReason } from '@/lib/skipApi';
import { recordPlayEvent } from '@/lib/aiCuration';
import AutoCover from '@/components/AutoCover';
import TrackLikeButton from '@/components/TrackLikeButton';
import BusinessExcludeButton from '@/components/player/BusinessExcludeButton';
import ShareButton from '@/components/ShareButton';
import AddToPlaylistButton from '@/components/AddToPlaylistButton';
import ReportButton from '@/components/moderation/ReportButton';
import { resolveMembership, PREVIEW_LIMIT_SECONDS } from '@/lib/membership';
import {
  getBusinessTrialGate, startVerifiedBusinessTrial,
  type BusinessTrialGate,
} from '@/lib/trialApi';
import { resolveStoreGate, isStorePlayerSurface } from '@/lib/storePlaybackGate';
import { useGateStore } from '@/store/gateStore';
import { trackShareUrl } from '@/lib/shareApi';
import { toast } from '@/store/toastStore';
import { audioSourceMatch, blobOwner, dropCachedAudio, playbackSrcFor, prepareCachedFallback } from '@/lib/audioCache';
import {
  logPlaybackDiagnostic, beaconPlaybackDiagnostic, takeReloadReason, type DiagnosticReason,
} from '@/lib/playbackDiagnostics';
import { pageBuildHash } from '@/lib/pwaBuildIdentity';
import { probeAudioLevel, snapshotPlayerVolume, formatLevelReport, isLevelProbeEnabled } from '@/lib/audioLevelProbe';
import { startBackgroundTicker } from '@/lib/backgroundTicker';
import { noteAutoplayBlocked, noteAudiblePlayback } from '@/lib/autoplayRecovery';
import { reloadApp, SELF_HEAL_RELOAD_KEY } from '@/lib/playbackGuard';
import { reloadLosesAutoplay } from '@/lib/gestureReloadPolicy';

/** 아이폰 웹: 페이지 재시작 전에 같은 문서 안 복구를 몇 바퀴 더 돌릴지. */
const GESTURE_REWIND_LIMIT = 3;

/** 자가치유 리로드 시각(부팅 루프 방지용). sessionStorage 라 탭이 닫히면 초기화된다. */
// 자가치유 리로드와 원격 복구 리로드가 **같은 쿨다운 창**을 쓴다(playbackGuard 소유).
// 따로 놀면 운영자가 누른 직후 워치독이 또 리로드하는 사고가 난다.

/**
 * 이 audio element 가 해당 트랙을 물고 있는지 (오프라인 캐시의 blob: src 포함).
 * 세 개의 이벤트 가드(timeupdate / loadedmetadata / durationchange)가 공유한다.
 */
function matchesTrack(audioUrl: string | null | undefined, currentSrc: string | null | undefined) {
  return audioSourceMatch(audioUrl, currentSrc, { origin: window.location.origin, blobOwner });
}


/** HTMLMediaElement.error.code → 사람 읽기용 이름 */
const MEDIA_ERROR_CODES: Record<number, string> = {
  1: 'ABORTED',
  2: 'NETWORK',
  3: 'DECODE',
  4: 'SRC_NOT_SUPPORTED',
};

/**
 * 세션당 1회만 실패 처리되는 트랙 id 집합.
 * 모듈 스코프라 페이지 이동/컴포넌트 언마운트해도 유지 (브라우저 탭 단위).
 * SRC_NOT_SUPPORTED / DECODE 등 "재생 불가" 가 확정된 트랙을 같은 세션에서
 * 자동 next 무한 루프로 다시 시도하지 않게 한다.
 *
 * X6.66 — 24시간+ 매장 무중단 운영 시 무한 누적 방지 (truncateSetOldest 로 cap).
 */
// 실패 명단은 수명이 있는 별도 모듈로 옮겼다 — failedTracks.ts 참고.
// 모듈 전역 Set 이던 시절에는 앱 재시작만이 복구 수단이었다.

// X6.66 — track-id 기반 Map/Set 무한 성장 차단 (매장 24h+ 무중단 운영 대비).
// 한 매장이 한 달 연속 운영해도 메모리 안정. JS Map/Set 은 삽입 순서 유지 → LRU 트림.
const MAX_TRACK_HISTORY = 500;

function truncateMapOldest<K, V>(map: Map<K, V>, max: number): number {
  if (map.size <= max) return 0;
  let removed = 0;
  const overflow = map.size - max;
  const iter = map.keys();
  for (let i = 0; i < overflow; i++) {
    const { value, done } = iter.next();
    if (done) break;
    map.delete(value);
    removed += 1;
  }
  return removed;
}


/** 재생 에러 토스트 디바운스 — 연속 실패 시 토스트 스택 방지(같은 메시지 1개). */
let lastErrorToastAt = 0;
/**
 * loadedmetadata 를 기다리는 한계 시간.
 *
 * 이 타임아웃이 잡으려는 것은 "이 파일은 이 기기에서 절대 못 연다" 는 경우다
 * (iOS 가 못 푸는 WAV 등). 그런 파일은 보통 error 이벤트로 먼저 걸러지고, 여기까지
 * 오는 건 duration 이 0:00 에 고착돼 조용히 멈춘 경우뿐이다.
 *
 * 예전 12초는 짧았다. 서버가 Range 를 쓰지 않고 200 으로 파일 전체를 내려주면
 * (에뮬레이터·느린 회선에서 실제로 그렇게 된다) 12초 안에 메타데이터가 못 온다.
 * 그러면 멀쩡한 파일을 "재생 불가" 로 처리해버린다 — 매장에서는 그게 곧 무음이다.
 * 느린 회선을 고장으로 오판하지 않을 만큼 늘렸다. 진짜 디코딩 실패는 error 이벤트가
 * 즉시 잡으므로, 이 시간을 늘려도 고장 감지가 늦어지지는 않는다.
 */
const META_TIMEOUT_MS = 25_000;

const ERROR_TOAST_DEBOUNCE_MS = 3_000;

/**
 * 0091-fix — 추천 toast dedup (세션 / 10분).
 * 큐 끝 → 추천 추가 → 다시 끝 → 또 추가 시 toast 폭주 방지.
 */
let lastRecommendToastAt = 0;
const RECOMMEND_TOAST_DEDUP_MS = 10 * 60 * 1000;

/**
 * Phase 5-2 — next track preload / crossfade readiness 상수.
 *
 * PRELOAD_LEAD_MS   : crossfade 시점 이전에 next audio 를 미리 준비하는 lead time.
 *                     remaining ∈ [crossfadeSeconds+1, crossfadeSeconds+LEAD/1000] 창 안에서
 *                     idempotent 하게 nextAudio.src 세팅.
 * READINESS_TIMEOUT : startCrossfade 진입 시 nextAudio.readyState<HAVE_FUTURE_DATA 이면
 *                     canplay/canplaythrough 를 최대 timeout ms 대기. 초과 시 fallback.
 * DECODE_SLOW_MS    : 대기가 이 값을 넘으면 [audio:decode:slow] 로그.
 */
const PHASE_5_2_PRELOAD_LEAD_MS = 8000;
const PHASE_5_2_READINESS_TIMEOUT_MS = 800;
const PHASE_5_2_DECODE_SLOW_MS = 300;

/**
 * Phase 5-2 — nextAudio 의 readyState 를 HAVE_FUTURE_DATA(3) 이상으로 대기.
 * setInterval 사용 X · canplay/canplaythrough event listener + 단일 timeout.
 * 이미 준비되어 있으면 즉시 resolve · 아니면 timeout ms 대기 후 fallback.
 * 이 함수는 아무런 audio.load() / src 재설정 / currentTime 변경도 하지 않음.
 */
function awaitAudioReadiness(
  audio: HTMLAudioElement,
  timeoutMs: number,
): Promise<{ ready: boolean; waitedMs: number; readyState: number; networkState: number }> {
  if (audio.readyState >= 3 /* HAVE_FUTURE_DATA */) {
    return Promise.resolve({
      ready: true,
      waitedMs: 0,
      readyState: audio.readyState,
      networkState: audio.networkState,
    });
  }
  const startedAt = performance.now();
  return new Promise((resolve) => {
    let done = false;
    const onCan = () => {
      if (done) return;
      done = true;
      cleanup();
      resolve({
        ready: true,
        waitedMs: performance.now() - startedAt,
        readyState: audio.readyState,
        networkState: audio.networkState,
      });
    };
    audio.addEventListener('canplay', onCan, { once: true });
    audio.addEventListener('canplaythrough', onCan, { once: true });
    const timerId = window.setTimeout(() => {
      if (done) return;
      done = true;
      cleanup();
      resolve({
        ready: false,
        waitedMs: performance.now() - startedAt,
        readyState: audio.readyState,
        networkState: audio.networkState,
      });
    }, timeoutMs);
    const cleanup = () => {
      audio.removeEventListener('canplay', onCan);
      audio.removeEventListener('canplaythrough', onCan);
      window.clearTimeout(timerId);
    };
  });
}

/** 큐 안에서 next index 계산 (shuffle/repeat 반영) — 미리보기용 (실제 next() 와 동일 로직) */
function computeNextIndex(
  queueLength: number,
  index: number,
  shuffle: boolean,
  shuffleOrder: number[],
  repeat: 'off' | 'all' | 'one',
): number | null {
  if (queueLength === 0) return null;
  if (repeat === 'one') return index;
  if (shuffle && shuffleOrder.length === queueLength) {
    const pos = shuffleOrder.indexOf(index);
    const nextPos = pos + 1;
    if (nextPos >= shuffleOrder.length) return repeat === 'all' ? shuffleOrder[0] : null;
    return shuffleOrder[nextPos];
  }
  if (index + 1 >= queueLength) return repeat === 'all' ? 0 : null;
  return index + 1;
}

/**
 * 지금 곡을 네트워크로 못 받는 매장 — 재생 순서상 다음 곡 중 **이미 로컬에 받아둔 곡**으로
 * 넘어간다. 성공하면 true, 대신 틀 곡이 없으면 false(호출측이 평소 경로로 진행).
 *
 * 화정점 2026-10: 느린 회선에서 다음 곡이 12초 넘게 안 받아져 무음이 시작됐다.
 * 로컬 곡이 있으면 회선 상태와 무관하게 즉시 소리가 난다. 순서가 조금 바뀌는 것은
 * 매장 BGM 에서 무음보다 훨씬 낫고, 건너뛴 곡은 다음 바퀴에 나온다.
 *
 * 준비(블롭 → object URL)가 비동기라, 그 사이 곡이 바뀌었으면 아무것도 하지 않는다.
 */
async function jumpToCachedTrack(trigger: 'meta_timeout' | 'stall_skip'): Promise<boolean> {
  const before = usePlayerStore.getState();
  const fromId = before.queue[before.index]?.id ?? null;
  const target = await prepareCachedFallback({
    urls: before.queue.map((t) => t.audio_url),
    index: before.index,
    order: before.shuffle ? before.shuffleOrder : null,
  });
  if (target === null) return false;
  const now = usePlayerStore.getState();
  if ((now.queue[now.index]?.id ?? null) !== fromId || now.queue[target]?.id !== before.queue[target]?.id) return false;
  void logPlaybackDiagnostic('playback_stalled', {
    reason: 'self_heal',
    playerMode: 'store',
    context: { kind: 'cached_fallback', trigger, fromTrackId: fromId, toTrackId: now.queue[target]?.id ?? null },
  });
  usePlayerStore.setState({ index: target, currentTime: 0, pendingSeekSec: null, playing: true });
  return true;
}

export default function Player() {
  // Phase 2-5 — MutableRefObject 로 변경. callback ref 안에서 .current 를 직접 대입해야 함.
  const audioARef = useRef<HTMLAudioElement | null>(null);
  const audioBRef = useRef<HTMLAudioElement | null>(null);
  const [activeIdx, setActiveIdx] = useState<0 | 1>(0); // 0=A, 1=B
  const activeRef = () => (activeIdx === 0 ? audioARef.current : audioBRef.current);
  const nextRef = () => (activeIdx === 0 ? audioBRef.current : audioARef.current);

  // Phase 2-5 hotfix — audio element 실제 mount 시점을 Guardian 에게 알리는 revision.
  // Player 는 `if (!current) return null;` 로 초기 mount 시 <audio> 를 render 안 하고,
  // queue 채워진 이후에야 refs 가 붙는다. Guardian effect 의 deps 에 이 revision 을
  // 포함시켜, ref 연결 순간 자동으로 setSinkId 를 재적용한다.
  const [audioMountRevision, setAudioMountRevision] = useState(0);
  const lastMountedARef = useRef<HTMLAudioElement | null>(null);
  const lastMountedBRef = useRef<HTMLAudioElement | null>(null);

  // FLIGHT-RECORDER-2 — Player/audio 인스턴스 식별.
  // 장애 직전에 Player 가 리마운트됐는지, audio 엘리먼트가 새로 만들어졌는지를
  // 사후에 판별할 수단이 지금까지 없었다(숙대점 조사 UNVERIFIED #9).
  const playerInstanceIdRef = useRef<string>(ensurePlayerInstanceId());
  /**
   * HARD RECOVERY — audio 엘리먼트 세대.
   *
   * skip 은 큐 index 만 옮기고 **같은 HTMLMediaElement** 에 새 src 를 꽂는다.
   * 엘리먼트/미디어 파이프라인이 죽어 있으면 곡을 아무리 넘겨도 같은 시체를 계속
   * 쓴다(숙대점 2026-09-13, 74곡 연속 playedSeconds=0). 이 값을 올리면 React 가
   * <audio> 를 통째로 언마운트하고 새로 만든다 — 브라우저가 옛 객체를 재사용할 수 없다.
   */
  const [audioGeneration, setAudioGeneration] = useState(0);
  const audioGenerationRef = useRef(0);
  audioGenerationRef.current = audioGeneration;
  /** onOnline 진행 확인 타이머. 세대/엘리먼트가 바뀌면 결과를 버리고, 정리 시 끊는다. */
  const probeTimerRef = useRef<number | null>(null);
  /** hard reset 실행 시각(performance.now). 검증 중이 아니면 null. */
  const hardResetAtRef = useRef<number | null>(null);
  /** 이번 정지 구간에서 hard reset 을 이미 썼는가 → 그래도 안 되면 페이지 재시작. */
  const hardResetDoneRef = useRef(false);
  const detachARef = useRef<(() => void) | null>(null);
  const detachBRef = useRef<(() => void) | null>(null);
  const setAudioARef = useCallback((node: HTMLAudioElement | null) => {
    audioARef.current = node;
    if (node && node !== lastMountedARef.current) {
      lastMountedARef.current = node;
      setAudioMountRevision((v) => v + 1);
      audioDebugWarn('[audio:sink:mount] audio A connected', { revisionBumpTo: 'next', hasNode: true });
      // Phase 2-6 진단 로그 E — audio ref mount 시 audio 객체 identity 를 부여하고 기록.
      // 이후 Guardian apply · Player play 로그의 audioObjectId 와 대조하기 위함.
      audioDebugWarn('[audio:sink:audio-ref]', {
        slot: 'A',
        audioObjectId: getAudioObjectId(node),
        sinkId: (node as HTMLAudioElement & { sinkId?: string }).sinkId,
        currentSrc: node.currentSrc,
      });
      // 순수 관측 — 재생 API 를 건드리지 않는다.
      detachARef.current?.();
      detachARef.current = attachMediaEventRecorder(node, getAudioObjectId(node));
    } else if (!node) {
      lastMountedARef.current = null;
      detachARef.current?.();
      detachARef.current = null;
    }
  }, []);
  const setAudioBRef = useCallback((node: HTMLAudioElement | null) => {
    audioBRef.current = node;
    if (node && node !== lastMountedBRef.current) {
      lastMountedBRef.current = node;
      setAudioMountRevision((v) => v + 1);
      audioDebugWarn('[audio:sink:mount] audio B connected', { revisionBumpTo: 'next', hasNode: true });
      audioDebugWarn('[audio:sink:audio-ref]', {
        slot: 'B',
        audioObjectId: getAudioObjectId(node),
        sinkId: (node as HTMLAudioElement & { sinkId?: string }).sinkId,
        currentSrc: node.currentSrc,
      });
      detachBRef.current?.();
      detachBRef.current = attachMediaEventRecorder(node, getAudioObjectId(node));
    } else if (!node) {
      lastMountedBRef.current = null;
      detachBRef.current?.();
      detachBRef.current = null;
    }
  }, []);

  const {
    queue,
    index,
    playlist,
    playlistContext,
    playing,
    shuffle,
    repeat,
    volume,
    currentTime,
    duration,
    shuffleOrder,
    pendingSeekSec,
    liveSeek,
    play,
    pause,
    toggle,
    next,
    prev,
    jumpTo,
    consumeLiveSeek,
    setShuffle,
    setRepeat,
    setVolume,
    toggleMute,
    setCurrentTime,
    setDuration,
    setPendingSeek,
  } = usePlayerStore();

  const { crossfadeEnabled, crossfadeSeconds, autoplayRecommendations } = usePlaybackSettingsStore();
  const businessMode = useBusinessStore((s) => s.businessMode);
  // Audio Output Phase 2 hotfix — audio element 두 개 각각에 sink guardian 적용.
  // useLayoutEffect 로 paint 이전 즉시 apply + loadstart/loadedmetadata/canplay
  // 이벤트마다 재확인. 재생 로직 무변경.
  //
  // Phase 2-4 — Guardian 이 { sinkReady, ensureSinkReady } 노출.
  //   • sinkReady = A/B 모두 audio.sinkId === desired 인 상태
  //   • ensureSinkReady 는 첫 play 직전에 attemptPlay 최상단에서 await
  const guardianA = useAudioSinkGuardian(audioARef, audioMountRevision);
  const guardianB = useAudioSinkGuardian(audioBRef, audioMountRevision);
  const sinkReady = guardianA.sinkReady && guardianB.sinkReady;
  const ensureSinkReady = useCallback(async (reason: string): Promise<boolean> => {
    const results = await Promise.allSettled([
      guardianA.ensureSinkReady(reason),
      guardianB.ensureSinkReady(reason),
    ]);
    const okA = results[0].status === 'fulfilled' && results[0].value === true;
    const okB = results[1].status === 'fulfilled' && results[1].value === true;
    return okA && okB;
  }, [guardianA, guardianB]);

  const current = queue[index];
  const playable = isPlayableUrl(current?.audio_url);
  const [expanded, setExpanded] = useState(false);
  const [showQueue, setShowQueue] = useState(false);
  const [errored, setErrored] = useState(false);
  const [crossfading, setCrossfading] = useState(false);

  // 미니플레이어 실측 높이를 --app-player-h 로. 페이지 마지막 콘텐츠가 이 바와
  // 하단탭에 가리지 않도록 하단 여백이 이 값을 더해 쓴다 (index.css).
  const playerBarRef = useMeasuredCssVar('--app-player-h');

  // X6.48: expanded full-screen player Esc + focus trap (a11y)
  // Esc 시 nested queue overlay 먼저 close, 없으면 expanded close
  const expandedRef = useRef<HTMLDivElement>(null);
  useModalA11y(expandedRef, {
    onClose: () => (showQueue ? setShowQueue(false) : setExpanded(false)),
    enabled: expanded,
  });

  // DEV 전용 — 콘솔에서 audio 상태를 직접 들여다보기 위한 진단 헬퍼.
  // 사용: window.__playerDiag() → { active: {currentSrc, currentTime, volume, muted, ...}, next, store }
  useEffect(() => {
    if (!import.meta.env.DEV) return;
    const w = window as unknown as { __playerDiag?: () => unknown };
    w.__playerDiag = () => {
      const a = activeRef();
      const n = nextRef();
      return {
        active: a ? { currentSrc: a.currentSrc, currentTime: a.currentTime, duration: a.duration, paused: a.paused, muted: a.muted, volume: a.volume, readyState: a.readyState, networkState: a.networkState, ended: a.ended } : null,
        next: n ? { currentSrc: n.currentSrc, paused: n.paused, volume: n.volume } : null,
        store: { playing, crossfading, activeIdx, currentTrackId: current?.id, currentTrackTitle: current?.title, currentTrackUrl: current?.audio_url },
      };
    };
    return () => { try { delete (w as { __playerDiag?: () => unknown }).__playerDiag; } catch { /* noop */ } };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeIdx, playing, crossfading, current?.id]);

  // 재생 레벨 자가진단 — 켜둔 세션에 한해, 앱 실행당 딱 한 번, 첫 곡에서.
  //
  // "소리가 작다" 는 제보는 원인이 셋(음원 / 플레이어 / 기기)인데 귀로는 구분이 안 된다.
  // 그래서 첫 곡이 실제로 재생될 때 그 파일을 따로 디코딩해 LUFS 를 재고,
  // 같은 순간의 audio.volume 과 같이 한 줄로 남긴다. 셋 중 어디를 봐야 할지 바로 나온다.
  //
  // 기본은 OFF 다 — 디코딩을 한 번 더 하는 값을 매장 태블릿이 매번 치를 이유가 없다.
  // 켜는 법은 isLevelProbeEnabled 주석 참고(?levelDiag=1 · localStorage · VITE_LEVEL_DIAG).
  //
  // warn 으로 찍는 이유: 프로덕션 빌드는 log/debug/info 를 지워서 logcat 에 안 남는다.
  // 재생 중인 엘리먼트에는 손대지 않는다(createMediaElementSource 는 되돌릴 수 없다).
  const levelProbeDoneRef = useRef(false);
  useEffect(() => {
    if (levelProbeDoneRef.current) return;
    if (!playing || !current?.audio_url) return;
    if (!isLevelProbeEnabled()) return;
    levelProbeDoneRef.current = true;

    // 캐시에 이미 받아둔 blob 이 있으면 그걸 잰다 — 네트워크를 다시 타지 않고,
    // 무엇보다 "실제로 재생된 그 바이트" 를 재게 된다.
    const url = playbackSrcFor(current.audio_url) || current.audio_url;
    void probeAudioLevel(url)
      .then((probe) => {
        const snap = snapshotPlayerVolume(
          usePlayerStore.getState().volume,
          activeIdx,
          audioARef.current,
          audioBRef.current,
        );
        console.warn(formatLevelReport(probe, snap));
      })
      .catch((e) => {
        console.warn('[레벨진단] 측정 실패 — 재생에는 영향 없음', e instanceof Error ? e.message : String(e));
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [playing, current?.id]);

  // 0078 — 미니 플레이어 볼륨 popover
  const [volumePopover, setVolumePopover] = useState(false);
  const volumeBtnRef = useRef<HTMLButtonElement>(null);
  const volumePopoverRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!volumePopover) return;
    function onDocClick(e: MouseEvent) {
      const t = e.target as Node;
      if (volumeBtnRef.current?.contains(t)) return;
      if (volumePopoverRef.current?.contains(t)) return;
      setVolumePopover(false);
    }
    document.addEventListener('mousedown', onDocClick);
    return () => document.removeEventListener('mousedown', onDocClick);
  }, [volumePopover]);

  // 0104 — 구독 게이트: anonymous 차단 / free 25초 미리듣기
  const session = useAuthStore((s) => s.session);
  const gateProfile = useAuthStore((s) => s.profile);
  const membership = resolveMembership(session, gateProfile);
  const openGate = useGateStore((s) => s.open);

  // 0530 — 사업자등록 게이트.
  //   · 등록 전   : 재생이 막힐 때 "사업자등록 후 3일 무료체험" 을 안내한다.
  //   · 등록 완료 : 체험이 아직 안 열렸으면 여기서 한 번 더 연다
  //                 (verify-business-number 엣지함수의 호출이 실패한 경우 복구 경로).
  // 자격 판정은 전부 서버(get_business_trial_gate / start_verified_business_trial).
  const refreshProfile = useAuthStore((s) => s.refreshProfile);
  const bizGateRef = useRef<BusinessTrialGate | null>(null);
  const sessionUserId = session?.user?.id ?? null;
  useEffect(() => {
    if (!sessionUserId || gateProfile?.account_type !== 'business') {
      bizGateRef.current = null;
      return;
    }
    let alive = true;
    void (async () => {
      const g = await getBusinessTrialGate();
      if (!alive) return;
      bizGateRef.current = g;
      if (!g?.can_start_trial) return;
      const r = await startVerifiedBusinessTrial();
      if (!alive || !r.ok) return;
      bizGateRef.current = await getBusinessTrialGate();
      toast.success('사업자등록 확인 — 3일 무료체험이 시작되었습니다.');
      void refreshProfile();
    })();
    return () => { alive = false; };
  }, [sessionUserId, gateProfile?.account_type, gateProfile?.free_trial_started_at, refreshProfile]);

  /** 재생 차단 시 띄울 문구. 사업자등록만 남은 회원에게는 체험 안내로 바꾼다. */
  function previewBlockMessage(): string {
    const g = bizGateRef.current;
    if (g && g.is_business && !g.paid && !g.trial_active && !g.trial_used && !g.registered) {
      return '사업자등록 후 3일 무료체험이 가능합니다. 등록하시면 바로 열립니다.';
    }
    return '무료회원에게는 미리듣기만 제공됩니다.';
  }
  // 전체화면 차단은 실제 매장 플레이어 화면에서만 — businessMode 플래그만 보면
  // 일반 페이지를 둘러보는 동안에도 재생이 막힌다.
  const onStorePlayerSurface = isStorePlayerSurface(useLocation().pathname);
  const pvTrackIdRef = useRef<string | null>(null);
  // 직전 리로드 사유 — 마운트 시 1회 회수(sessionStorage 1회성). 자동재생 차단 기록에 함께 남긴다.
  const lastReloadReasonRef = useRef<DiagnosticReason>(takeReloadReason());
  const previewSecRef = useRef(0);
  const previewBlockedRef = useRef(false);
  const previewLastTRef = useRef(0);

  const skipChainRef = useRef(0);
  useEffect(() => {
    if (playable) skipChainRef.current = 0;
  }, [current?.id, playable]);

  /* ---------- 스킵률 기반 메타데이터 위반 감지 (silent, fire-and-forget) ---------- */
  // 직전 트랙의 재생 진행도 스냅샷 (onTimeUpdate 가 갱신). 트랙 변경 시 스킵 판정에 사용.
  const skipProgressRef = useRef<{ id: string; played: number; duration: number } | null>(null);
  // 자연 종료(onEnded)로 넘어간 트랙 id — 스킵 아님.
  const naturalEndRef = useRef<string | null>(null);
  // 이전 버튼으로 넘어간 경우 — 스킵 아님 (one-shot).
  const prevPressedRef = useRef(false);
  // 다음 트랙 변경의 스킵 사유 (다음 버튼=manual_skip / 큐에서 다른 곡 선택=select_other).
  const skipReasonRef = useRef<SkipReason>('manual_skip');
  // 스킵 판정 중복 방지용 — 현재 트랙 id 기준으로 직전 트랙 1회만 평가.
  const prevTrackIdForSkipRef = useRef<string | null>(null);

  useEffect(() => {
    setErrored(false);
  }, [current?.id]);

  /* ---------- 0104 구독 게이트 ---------- */
  // 곡 변경 시 미리듣기 타이머 리셋
  useEffect(() => {
    pvTrackIdRef.current = current?.id ?? null;
    previewSecRef.current = 0;
    previewBlockedRef.current = false;
    previewLastTRef.current = 0;
  }, [current?.id]);

  // 재생 시작 시 게이트: anonymous 차단 + free 미리듣기 초과 차단 (모든 진입점 단일 choke, fallback)
  //
  // BRAND-PLAYER-SUBSCRIPTION-GATE-1 — 매장 모드에서는 무료 등급에 미리듣기를 주지 않는다.
  // 25초만 나오고 멈추면 무인 매장에서는 "음악이 중간에 끊긴다" 와 구분이 안 되고,
  // 점주도 운영자도 원인을 알 수 없다. 재생을 시작하지 않고 이유를 전체화면으로 명시한다.
  // (데모 계정은 membership 이 premium 으로 해석돼 이 게이트에 걸리지 않는다 — 의도된 무제한)
  useEffect(() => {
    const gate = resolveStoreGate({ membership, businessMode, onStorePlayerSurface });
    if (gate === 'allow') {
      if (usePlaybackHealthStore.getState().subscriptionBlocked) {
        usePlaybackHealthStore.getState().setSubscriptionBlocked(false);
      }
      return;
    }
    // 이 분기는 이제 매장 플레이어 화면에서만 걸린다 — 그 화면에는 이유를 설명하는
    // PlaybackBlockedOverlay 가 마운트돼 있다. 일반 페이지는 preview 로 내려가 25초 미리듣기와
    // 업셀 모달을 받는다(예전에는 여기로 떨어져 안내도 소리도 없이 죽었다).
    if (gate === 'subscription_required') {
      usePlaybackHealthStore.getState().setSubscriptionBlocked(true);
      if (playing) pause();
      return;
    }
    if (!playing) return;
    if (gate === 'login_required') {
      pause();
      toast.info('로그인 후 이용해주세요.');
      openGate('login');
    } else if (
      gate === 'preview' &&
      previewBlockedRef.current &&
      pvTrackIdRef.current === current?.id
    ) {
      pause();
      openGate('upsell');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [playing, membership, businessMode, onStorePlayerSurface, current?.id]);

  /* ---------- 0093 MediaSession API: 잠금화면 / 이어폰 / Bluetooth 컨트롤 ---------- */
  useEffect(() => {
    if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return;
    if (!current) {
      try { navigator.mediaSession.metadata = null; } catch { /* noop */ }
      return;
    }
    try {
      const artwork = current.cover_url
        ? [
            { src: current.cover_url, sizes: '96x96', type: 'image/png' },
            { src: current.cover_url, sizes: '192x192', type: 'image/png' },
            { src: current.cover_url, sizes: '512x512', type: 'image/png' },
          ]
        : [];
      navigator.mediaSession.metadata = new MediaMetadata({
        title: current.title ?? '',
        artist: current.artist ?? playlist?.title ?? '',
        album: playlist?.title ?? '',
        artwork,
      });
    } catch {
      /* MediaMetadata 미지원 환경 silent */
    }
    // current?.id/title/artist/cover_url 변경 시만 mediaSession 갱신 — current 전체는 의도적 제외 (잦은 ref 변경)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [current?.id, current?.title, current?.artist, current?.cover_url, playlist?.title]);

  useEffect(() => {
    if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return;
    const ms = navigator.mediaSession;
    const setH = (action: MediaSessionAction, h: MediaSessionActionHandler | null) => {
      try { ms.setActionHandler(action, h); } catch { /* 일부 액션 미지원 시 throw */ }
    };
    setH('play', () => { if (!playing) toggle(); });
    setH('pause', () => { if (playing) toggle(); });
    setH('previoustrack', () => prev());
    setH('nexttrack', () => next());
    setH('seekto', (details) => {
      const audio = activeRef();
      if (!audio || typeof details?.seekTime !== 'number') return;
      try { audio.currentTime = details.seekTime; setCurrentTime(details.seekTime); } catch { /* noop */ }
    });
    return () => {
      setH('play', null); setH('pause', null);
      setH('previoustrack', null); setH('nexttrack', null);
      setH('seekto', null);
    };
    // activeRef 는 ref 객체 (안정) — deps 에 포함하면 끝없는 재등록
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [playing, toggle, prev, next, setCurrentTime]);

  // BRAND-PLAYER-UX-5 — live seek 적용(Audio Element Owner 전용 경로).
  //   · UI 는 store.seekTo(sec) 만 호출 → 여기서만 실제 audio.currentTime 변경.
  //   · Track Identity 검증(곡 변경 race 방지) + crossfade 중 skip + duration clamp.
  //   · Analytics/Heartbeat: 별도 이벤트 없이 currentTime 동기화만(heartbeat 는 currentTime 참조).
  useEffect(() => {
    if (!liveSeek) return;
    const apply = () => {
      const audio = activeRef();
      const st = usePlayerStore.getState();
      const curId = st.queue[st.index]?.id;
      const d = audio ? audio.duration : NaN;
      if (audio && curId === liveSeek.trackId && !crossfading && Number.isFinite(d) && d > 0) {
        const target = Math.min(Math.max(liveSeek.sec, 0), Math.max(0, d - 0.1));
        try { audio.currentTime = target; setCurrentTime(target); } catch { /* iOS 가끔 거부 */ }
      }
    };
    apply();
    consumeLiveSeek();
    // activeRef 는 안정 ref. crossfading/liveSeek 변경 시에만 재실행.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [liveSeek, crossfading, consumeLiveSeek, setCurrentTime]);

  // playbackState 동기화 — 잠금화면 play/pause 아이콘
  useEffect(() => {
    if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return;
    try {
      navigator.mediaSession.playbackState = current ? (playing ? 'playing' : 'paused') : 'none';
    } catch { /* noop */ }
    // current 전체는 의도적 제외 — id 변경만 트리거
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [playing, current?.id]);

  // 잠금화면 진행바(스크러버) — duration/position 동기화. floor(currentTime) 의존 → ~1초마다 갱신.
  useEffect(() => {
    if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return;
    const ms = navigator.mediaSession as MediaSession & { setPositionState?: (s?: MediaPositionState) => void };
    if (typeof ms.setPositionState !== 'function') return;
    try {
      if (current && Number.isFinite(duration) && duration > 0) {
        ms.setPositionState({ duration, position: Math.min(Math.max(currentTime, 0), duration), playbackRate: 1 });
      } else {
        // 인자 없이 호출해야 상태가 초기화됨 ({} 는 duration 누락으로 TypeError)
        ms.setPositionState();
      }
    } catch { /* noop */ }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [current?.id, duration, Math.floor(currentTime)]);

  /* ---------- analytics: start / 15s / 30s / complete ---------- */
  const userId = useAuthStore((s) => s.user?.id ?? null);
  const startedTrackIdRef = useRef<string | null>(null);
  const milestoneSentRef = useRef(false);
  // X4.3 — pev2 session id (페이지 로드당 stable, anonId + load time)
  const pev2SessionRef = useRef<string>(`${getAnonymousId()}-${Date.now()}`);
  // X4.3 — milestone tracking refs (트랙 변경 시 reset)
  const pev2MilestonesRef = useRef<{ track: string | null; sent: Set<string> }>({ track: null, sent: new Set() });
  // X4.3.1 — replay 감지: 같은 session 에서 이미 play_start 시작한 track 기록
  const pev2StartedTracksRef = useRef<Map<string, number>>(new Map());
  const recentSentRef = useRef<string | null>(null);
  // onError 등 이벤트 핸들러에서 예약하는 auto-next 타이머. 언마운트/재예약 시 정리해
  // 마운트 해제 후 stale next() 발화를 막는다.
  const nextTimerRef = useRef<number | null>(null);
  // Phase 3-1 — dual audio engine hardening.
  //   • lastEndedAtRef: onEnded 중복 발화 500ms dedup
  //   • lastProgressRef: currentTime 진행 tracking (stuck 감지 기준)
  //   • lastStuckRecoveryAtRef: recovery play 1초 cooldown
  //   • 이전 재생 로직 무변경 — guard 만 추가
  const lastEndedAtRef = useRef<{ trackId: string | null; ts: number }>({ trackId: null, ts: 0 });
  const lastProgressRef = useRef<{ trackId: string | null; ct: number; ts: number }>({ trackId: null, ct: 0, ts: 0 });
  const lastStuckRecoveryAtRef = useRef<number>(0);

  // Phase 4-1 — Recovery Manager ref (Phase 3-2 checkAudioHealth · onError · visibility
  //             · online 핸들러가 stale closure 없이 recoverAudio 호출).
  //             실제 함수는 useAudioRecoveryManager 후 대입.
  const recoverAudioRef = useRef<((reason: RecoveryReason, detail?: Record<string, unknown>) => Promise<void>) | null>(null);

  // Phase 6-1 — SessionState ↔ Recovery Manager cross-dependency lazy refs.
  // Session 은 recovery 진행 중 여부를 알아야 하고, Recovery 는 진입 시점 세션 상태를
  // 기록해야 한다. 두 hook 이 서로를 참조하므로 useRef 를 통해 지연 연결한다.
  const isRecoveringLazyRef = useRef<() => boolean>(() => false);
  const getSessionStateLazyRef = useRef<() => AudioSessionState>(() => 'idle');
  // Phase 6-1 — recordSessionTransition 을 checkAudioHealth · 이벤트 핸들러에서
  // 참조하기 위한 stable ref (useAudioSessionState 후 대입).
  const recordSessionTransitionRef = useRef<((reason: string) => AudioSessionState) | null>(null);
  // Phase 6-2 — Invalid State Guard 도 checkAudioHealth 에서 piggyback.
  const runInvalidStateCheckRef = useRef<((reason: string) => void) | null>(null);

  // Phase 5-1 — Lifecycle Audit 용 counter (Phase 3-1 native listener useEffect
  //             attach/detach 시 증가). flag OFF 이면 값 그대로 · 부작용 없음.
  const listenerAttachCountRef = useRef<number>(0);
  const listenerDetachCountRef = useRef<number>(0);

  // ============================================================
  // Phase 3-2 — Audio Engine Health Monitor
  // ============================================================
  // 이벤트 기반. 새 polling / setInterval 없음.
  // 기존 이벤트 훅 (onTimeUpdate · onCanPlay · onEnded · native listeners ·
  // visibility/focus/pageshow · crossfade complete/abort) 안에서 checkAudioHealth
  // 를 호출하면 snapshot 생성 → issue 평가 → 위험 상태별 최소 복구.
  // Phase 2 sinkId · Phase 3-1 guard 로직은 무변경.
  type HealthIssue =
    | 'inactive-playing'
    | 'active-stalled'
    | 'sink-mismatch'
    | 'both-playing'
    | 'neither-playing-while-playing-state'
    | 'crossfade-stuck';
  const HEALTH_COOLDOWN_MS = 1000;

  // React state snapshot ref — native listener 안에서도 stale closure 없이 접근.
  const healthStateRef = useRef({
    activeIdx: 0 as 0 | 1,
    playing: false,
    crossfading: false,
    sinkReady: false,
    currentTrackId: null as string | null,
    crossfadeSeconds: 0,
  });
  healthStateRef.current = {
    activeIdx,
    playing,
    crossfading,
    sinkReady,
    currentTrackId: current?.id ?? null,
    crossfadeSeconds,
  };

  // FLIGHT-RECORDER-2 — 블랙박스 수명주기.
  // 평상시 서버 전송은 0건이다. 링버퍼에만 쌓다가 정지가 감지될 때만 flush 한다.
  const stallRecoveryLevelRef = useRef<string | null>(null);
  /** 직전에 기록한 정지 모양. 같은 모양을 매 tick 기록하지 않기 위한 것(유계 로그). */
  const lastFreezeKindRef = useRef<AudioFreezeKind>('NONE');
  useEffect(() => {
    const pid = playerInstanceIdRef.current;
    initFlightRecorder(pid);
    setFlightContextProvider(() => {
      const st = usePlayerStore.getState();
      const h = healthStateRef.current;
      const activeEl = h.activeIdx === 0 ? audioARef.current : audioBRef.current;
      return {
        trackId: st.queue[st.index]?.id ?? null,
        queueIndex: st.index,
        queueLength: st.queue.length,
        activeAudioElementId: activeEl ? getAudioObjectId(activeEl) : null,
        crossfadeActive: h.crossfading,
        recoveryLevel: stallRecoveryLevelRef.current,
      };
    });
    recordFlightEvent('PLAYER_MOUNT');
    // 원격 복구 명령이 **같은 hard reset 경로**를 부를 수 있게 등록한다.
    // 별도 복구 구현을 만들지 않는다.
    registerHardRecovery(() => { runHardResetRef.current(); });
    return () => {
      registerHardRecovery(null);
      recordFlightEvent('PLAYER_UNMOUNT');
      resetFlightRecorder();
    };
  }, []);

  /**
   * 링버퍼를 서버로 1회 내보낸다. 레이트 리밋(10분/일20회)에 걸리면 조용히 넘어간다.
   * 매장 모드에서만 보낸다 — 일반 청취자에게는 아무 동작도 하지 않는다.
   * 전송 실패는 logPlaybackDiagnostic 안에서 삼켜지므로 재생에 영향이 없다.
   */
  const flushFlightRecorderRef = useRef<(trigger: Parameters<typeof tryBuildFlush>[0], note?: string) => void>(() => {});
  flushFlightRecorderRef.current = (trigger, note) => {
    if (!businessMode) return;
    const payload = tryBuildFlush(trigger, note ? { note } : {});
    if (!payload) return;
    void logPlaybackDiagnostic('playback_stalled', {
      reason: trigger === 'media_error' ? 'media_error' : 'self_heal',
      playerMode: 'store',
      context: payload,
    });
  };

  // ensureSinkReady 는 useCallback → 각 렌더마다 재생성. ref 로 보관해서
  // stable checkAudioHealth 가 접근.
  const ensureSinkReadyRef = useRef(ensureSinkReady);
  ensureSinkReadyRef.current = ensureSinkReady;

  // crossfade-stuck 감지용 — startCrossfade 에서 set, completeSwap/cancelCrossfade
  // 에서 clear. 0 이면 crossfade 진입 안 함.
  const crossfadeStartedAtRef = useRef<number>(0);

  // Phase 5-2 — next audio preload state.
  // • preloadedNextIdRef: 마지막으로 preload 한 next track id (idempotent guard).
  // • preloadTimeoutRef : preload 타임아웃 setTimeout handle (cleanup 용).
  const preloadedNextIdRef = useRef<string | null>(null);
  const preloadTimeoutRef = useRef<number | null>(null);

  // per-issue 1초 cooldown
  const healthLastRecoveryRef = useRef<Map<HealthIssue, number>>(new Map());

  // active-stalled 감지용 — snapshot 시점 활성 audio 의 currentTime 진행 tracking.
  // Phase 3-1 lastProgressRef 와 별도 (event context 다름).
  const healthLastActiveProgressRef = useRef<{ trackId: string | null; ct: number; ts: number }>({
    trackId: null, ct: 0, ts: 0,
  });

  const checkAudioHealth = useCallback((reason: string) => {
    // Phase 6-1 — 이벤트 진입 시점에 SessionState 전이 기록 (health 판단 로직에는 영향 X).
    // recordSessionTransition 은 상태가 실제로 바뀔 때만 history/log 를 push.
    recordSessionTransitionRef.current?.(reason);
    // Phase 6-2 — Invalid State 감지 + pause 계열 최소 보정 (play() 는 절대 호출 X).
    runInvalidStateCheckRef.current?.(reason);
    const state = healthStateRef.current;
    const a = audioARef.current;
    const b = audioBRef.current;
    const activeEl = state.activeIdx === 0 ? a : b;
    const inactiveEl = state.activeIdx === 0 ? b : a;

    type SlotSnap = {
      paused: boolean; ended: boolean; currentTime: number; duration: number;
      volume: number; muted: boolean; readyState: number; networkState: number;
      sinkId: string; currentSrc: string;
    };
    const snapshotSlot = (el: HTMLAudioElement | null): SlotSnap | null => el ? {
      paused: el.paused,
      ended: el.ended,
      currentTime: el.currentTime,
      duration: Number.isFinite(el.duration) ? el.duration : 0,
      volume: el.volume,
      muted: el.muted,
      readyState: el.readyState,
      networkState: el.networkState,
      sinkId: (el as HTMLAudioElement & { sinkId?: string }).sinkId ?? '',
      currentSrc: el.currentSrc,
    } : null;

    const desiredSinkId = useAudioOutputStore.getState().sinkId;
    const active = snapshotSlot(activeEl);
    const inactive = snapshotSlot(inactiveEl);

    const issues: HealthIssue[] = [];

    // inactive-playing (crossfade 아닌 상태에서 inactive 재생 중)
    if (!state.crossfading && inactive && !inactive.paused) {
      issues.push('inactive-playing');
    }
    // both-playing (crossfade 아닌 상태에서 둘 다 재생 중 — 이중 재생)
    if (!state.crossfading && active && inactive && !active.paused && !inactive.paused) {
      issues.push('both-playing');
    }
    // sink-mismatch — sinkReady 승격됐는데 실제 active.sinkId 가 desired 와 다름
    if (desiredSinkId && state.sinkReady && active && active.sinkId !== desiredSinkId) {
      issues.push('sink-mismatch');
    }
    // neither-playing-while-playing-state
    if (state.playing && !state.crossfading && active && active.paused && (!inactive || inactive.paused)) {
      issues.push('neither-playing-while-playing-state');
    }
    // active-stalled — playing 이면서 active !paused && !ended · ct 정지 > 2.5s
    if (state.playing && active && !active.paused && !active.ended) {
      const nowTs = performance.now();
      const last = healthLastActiveProgressRef.current;
      if (
        last.trackId === state.currentTrackId &&
        Math.abs(active.currentTime - last.ct) < 0.01 &&
        nowTs - last.ts > 2500
      ) {
        issues.push('active-stalled');
      }
      if (Math.abs(active.currentTime - last.ct) >= 0.01 || last.trackId !== state.currentTrackId) {
        healthLastActiveProgressRef.current = {
          trackId: state.currentTrackId, ct: active.currentTime, ts: nowTs,
        };
      }
    }
    // crossfade-stuck — crossfading + bothPlaying + 시간 초과
    if (
      state.crossfading && active && inactive &&
      !active.paused && !inactive.paused &&
      crossfadeStartedAtRef.current > 0
    ) {
      const elapsed = performance.now() - crossfadeStartedAtRef.current;
      if (elapsed > (state.crossfadeSeconds * 1000) + 2000) {
        issues.push('crossfade-stuck');
      }
    }

    if (issues.length === 0) return;

    // Phase 6-1 — health log 에 현재 SessionState 포함 (관측 통합).
    const sessionState = getSessionStateLazyRef.current();
    for (const issue of issues) {
      audioDebugWarn('[audio:health]', {
        reason,
        issue,
        activeIdx: state.activeIdx,
        playing: state.playing,
        crossfadeInProgress: state.crossfading,
        sinkReady: state.sinkReady,
        desiredSinkId,
        currentTrackId: state.currentTrackId,
        sessionState,
        active,
        inactive,
      });

      // per-issue 1초 cooldown
      const nowRec = performance.now();
      const lastRec = healthLastRecoveryRef.current.get(issue) ?? 0;
      if (nowRec - lastRec < HEALTH_COOLDOWN_MS) continue;
      healthLastRecoveryRef.current.set(issue, nowRec);

      const action =
        issue === 'inactive-playing' || issue === 'both-playing' ? 'inactive.pause+volume=0' :
        issue === 'sink-mismatch' ? 'ensureSinkReady(health-monitor)' :
        issue === 'active-stalled' || issue === 'neither-playing-while-playing-state' ? 'active.play()' :
        issue === 'crossfade-stuck' ? 'forceCompleteCrossfade' :
        'noop';

      // Phase 4-1 — issue → recovery reason mapping · Recovery Manager 위임.
      // 기존 Phase 3-2 직접 액션은 제거 · recoverAudio 가 단일 진입점.
      // Recovery Manager 내부에 per-reason cooldown / escalation 이 있어 안전.
      const reasonMap: Record<string, RecoveryReason | undefined> = {
        'inactive-playing': 'inactive-playing',
        'both-playing': 'both-playing',
        'sink-mismatch': 'sink-mismatch',
        'active-stalled': 'stalled',
        'neither-playing-while-playing-state': 'neither-playing',
        'crossfade-stuck': 'crossfade-stuck',
      };
      const mappedReason = reasonMap[issue];
      if (mappedReason && recoverAudioRef.current) {
        void recoverAudioRef.current(mappedReason, { source: 'health-monitor', action });
        audioDebugWarn('[audio:health:recovery]', { issue, action, ok: true, delegated: mappedReason });
      } else {
        audioDebugWarn('[audio:health:recovery]', { issue, action, ok: false, error: 'recoverAudio unavailable' });
      }
    }
  }, []);

  // ============================================================
  // Phase 3-3 — Long-Run Playback Stability Test Harness
  // ============================================================
  // 매장 12h/24h 장시간 재생 관측용. 활성화 flag 가 켜졌을 때만 hook 내부에서
  // 30초 tick + 10분 summary interval 을 생성. flag OFF 일 때는 no-op — 새
  // polling / setInterval 0. 관찰 전용 · 재생 로직 변경 없음.
  //
  // 활성화: URL `?audioLongRun=1` 또는 localStorage 'deudda.audioLongRun'='1'
  const { getLongRunSummary } = useAudioLongRunDiagnostics({
    audioARef,
    audioBRef,
    getActiveIdx: () => activeIdx,
    getPlaying: () => playing,
    getCrossfading: () => crossfading,
    getSinkReady: () => sinkReady,
    getCurrentTrackId: () => current?.id ?? null,
  });

  // ============================================================
  // Phase 4-1 — Self-Healing Audio Recovery Manager
  // ============================================================
  // Phase 3-2 health monitor / onError / visibility·network 복귀 시 단계적
  // 자동 복구. reason 별 1s cooldown · 10s window 5회 → escalation 60s.
  // Phase 6-1 — Audio Session State Machine (관측 전용).
  // 재생 로직 변경 없음 · Recovery / Health / Dashboard 가 단일 상태 모델 참조.
  const {
    getCurrentSessionState,
    getSessionSummary,
    recordTransition: recordSessionTransition,
  } = useAudioSessionState({
    audioARef,
    audioBRef,
    getActiveIdx: () => activeIdx,
    getPlaying: () => playing,
    getCrossfading: () => crossfading,
    getCurrentTrackId: () => current?.id ?? null,
    getErrored: () => errored,
    getRecovering: () => isRecoveringLazyRef.current(),
  });
  // Lazy ref 로 Recovery ↔ Session cross-wiring.
  getSessionStateLazyRef.current = getCurrentSessionState;
  recordSessionTransitionRef.current = recordSessionTransition;

  // getForceCompleteCrossfade 는 closure — forceCompleteCrossfadeRef 는 line 1165
  // 근방 crossfade engine 섹션에서 선언되지만, 함수 호출 시점에는 이미 정의된 상태.
  const { recoverAudio, getRecoveryHistory, getRecoverySummary, isRecovering } = useAudioRecoveryManager({
    audioARef,
    audioBRef,
    getActiveIdx: () => activeIdx,
    getCrossfading: () => crossfading,
    getForceCompleteCrossfade: () => forceCompleteCrossfadeRef.current,
    ensureSinkReady,
    // Phase 4-1 autoplay hotfix — Recovery Manager 가 사용자 재생 의도 확인.
    // playing=false 이면 어떤 recovery 경로도 active.play() 호출 X + 이미 재생
    // 중이면 강제 pause. UI 와 DOM 상태 sync.
    getPlayingExpected: () => playing,
    // Phase 6-1 SessionState — 진입 시점 상태 스냅샷 (관측 전용).
    getSessionState: () => getSessionStateLazyRef.current(),
  });
  // Phase 6-1 — recoverAudio wrapper: Recovery 진입 시 sync 로 inProgressRef=true 가
  // 설정된 직후 recordSessionTransition 을 호출해 'recovering' state 를 기록.
  // 완료 후 다시 호출해 다음 state 로 전이 기록. Recovery priority · 실행 로직은
  // 무변경 (wrapper 는 pre/post 로그만 담당).
  const recoverAudioWithSession: (
    reason: RecoveryReason,
    detail?: Record<string, unknown>,
  ) => Promise<void> = async (reason, detail) => {
    // recoverAudio 는 첫 await 이전 sync 코드에서 inProgressRef 를 세팅한다.
    // Promise 참조를 먼저 확보한 뒤 transition 을 기록해야 최신 flag 반영됨.
    const promise = recoverAudio(reason, detail);
    recordSessionTransition(`recovery:${reason}`);
    try {
      await promise;
    } finally {
      recordSessionTransition(`recovery-end:${reason}`);
    }
  };
  // Phase 4-1 — 다른 handler 에서 recoverAudio 를 stable ref 로 접근
  recoverAudioRef.current = recoverAudioWithSession;
  // Phase 6-1 — Recovery 진행 flag 를 Session 이 참조.
  isRecoveringLazyRef.current = isRecovering;

  // Phase 6-2 — Invalid State Detector / State Consistency Guard.
  // 관측 + pause 계열 최소 보정만 담당. play() / load() / src / currentTime 무변경.
  // Recovery 진행 중이면 보정 skip 하여 Recovery Manager 와 경합 방지.
  const { runCheck: runInvalidStateCheck, getInvalidStateSummary } = useAudioInvalidStateGuard({
    audioARef,
    audioBRef,
    getActiveIdx: () => activeIdx,
    getPlaying: () => playing,
    getCrossfading: () => crossfading,
    getSinkReady: () => sinkReady,
    getDesiredSinkId: () => useAudioOutputStore.getState().sinkId,
    getSessionSummary,
    getIsRecovering: isRecovering,
  });
  // checkAudioHealth 에서 참조하는 lazy ref 에 연결.
  runInvalidStateCheckRef.current = runInvalidStateCheck;

  // Phase 5-1 — Memory Leak Detection & Lifecycle Audit.
  // flag ON (audioDebug 또는 audioLongRun) 이면 60초 tick 으로 snapshot + leak
  // warning. flag OFF 이면 no-op. Dashboard 폴링용 getLifecycleSummary 반환.
  const { getLifecycleSummary } = useAudioLifecycleAudit({
    audioARef,
    audioBRef,
    getActiveIdx: () => activeIdx,
    getCrossfading: () => crossfading,
    getCrossfadeStartedAtMs: () => crossfadeStartedAtRef.current,
    getLongRunActive: () => getLongRunSummary().active,
    getDashboardActive: () => document.querySelector('[data-audio-diagnostics-dashboard]') !== null,
    getRafActive: () => crossfadeRafRef.current !== null,
    getTimeoutActive: () => crossfadeTimeoutRef.current !== null,
    getListenerAttachCount: () => listenerAttachCountRef.current,
    getListenerDetachCount: () => listenerDetachCountRef.current,
  });

  // Phase 6-3 — 24h Burn-in Certification.
  // 순수 계산 hook · 신규 interval / polling 0. Dashboard 1초 tick 에서 폴링.
  // 로그는 10분 throttle + status 전이 시 즉시 pass/fail (audioDebugWarn gate).
  const { getBurnInSummary, maybeLogSummary: maybeLogBurnInSummary } = useAudioBurnInCertification({
    getLongRunSummary,
    getLifecycleSummary,
    getRecoverySummary,
    getInvalidStateSummary,
    getSessionSummary,
  });
  // Phase 6-3 — 운영자 콘솔 진단 helper (`window.__audioBurnIn()`).
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const w = window as unknown as { __audioBurnIn?: () => BurnInSummary | null };
    w.__audioBurnIn = () => {
      try { return getBurnInSummary(); } catch { return null; }
    };
    return () => {
      try { delete (w as { __audioBurnIn?: () => BurnInSummary | null }).__audioBurnIn; } catch { /* noop */ }
    };
  }, [getBurnInSummary]);

  // 메타데이터(loadedmetadata) 로딩 타임아웃 — duration 0:00 으로 멈춰있으면 재생 불가로 처리.
  const metaTimerRef = useRef<number | null>(null);
  // NETWORK(코드2) 오류 곡당 1회 자동 재시도 추적.
  // X6.62: 매장모드 신뢰성 — Set → Map (트랙별 retry 횟수). 매장 3회 / 일반 1회.
  const networkRetriedRef = useRef<Map<string, number>>(new Map());
  // BRAND-PLAYER-UNATTENDED-RECOVERY-1 — 매장/브랜드 무인 운영 자동 스킵 추적.
  //   • streak: 연속 자동 스킵 횟수 (정상 재생 1회로 리셋)
  //   • pendingId: 자동 스킵 예약이 걸린 트랙 (중복 예약 방지)
  // 전 곡이 실패하는 전면 장애(네트워크 단절)에서 3초마다 큐를 무한 순회하며
  // 서버를 두드리는 것을 막기 위해 streak 이 쌓이면 백오프한다.
  const autoSkipStreakRef = useRef<number>(0);
  const autoSkipPendingIdRef = useRef<string | null>(null);
  function clearMetaTimer() {
    if (metaTimerRef.current !== null) { window.clearTimeout(metaTimerRef.current); metaTimerRef.current = null; }
  }
  useEffect(() => {
    return () => {
      if (nextTimerRef.current !== null) {
        window.clearTimeout(nextTimerRef.current);
        nextTimerRef.current = null;
      }
      clearMetaTimer();
    };
  }, []);

  // 네트워크 끊김/복귀 처리 — offline 표시, online 복귀 시 재생 자동 재시도 (매장 무중단)
  useEffect(() => {
    const setOnline = usePlaybackHealthStore.getState().setOnline;
    function onOffline() {
      setOnline(false);
    }
    /** 회선 복귀 후 실제 복구 — 소스를 다시 잡고 재생을 건다. */
    function reloadAndPlay(audio: HTMLAudioElement | null) {
      const st = usePlayerStore.getState();
      if (!audio || !st.playing || !isPlayableUrl(st.queue[st.index]?.audio_url)) return;
      try { audio.load(); } catch { /* noop */ }
      const p = observePlay(audio.play(), 'online-recovery', audio);
      if (p && typeof p.catch === 'function') p.catch(() => { /* autoplay 정책 등 — 무시 */ });
    }

    function onOnline() {
      setOnline(true);
      const audio = activeRef();

      // 회선이 돌아왔다고 **소리가 나고 있는 재생을 끊지 않는다.**
      // 예전에는 무조건 audio.load() 를 불렀다. 그러면 IndexedDB 캐시로 멀쩡히
      // 이어지던 곡이 Wi-Fi 가 한 번 깜빡일 때마다 처음으로 되감겼다.
      //
      // 그렇다고 audioActive 만 보고 손을 떼면 반대 사고가 난다: 숙대점 유형의
      // 무음 정지는 paused=false 이고 pause 이벤트도 오지 않아 audioActive 가
      // true 로 남는다(= false positive). 그 상태에서 아무것도 안 하면 재연결이
      // 복구 기회가 되지 못한다.
      //
      // 그래서 **1.5초 뒤 재생 위치가 실제로 움직였는지 확인한 뒤에만** 손을 뗀다.
      // 판단 기준은 여기서도 플래그가 아니라 실제 진행이다.
      if (audio && !audio.paused && usePlaybackHealthStore.getState().audioActive) {
        // 확인 시작 시점의 좌표를 전부 붙잡아 둔다. 1.5초 뒤에 하나라도 달라져
        // 있으면 이 타이머는 **철 지난 것**이므로 결과를 버린다.
        const beforeEl = audio;
        const beforeCt = audio.currentTime;
        const beforeTrack = usePlayerStore.getState().queue[usePlayerStore.getState().index]?.id ?? null;
        const beforeGeneration = audioGenerationRef.current;

        probeTimerRef.current = window.setTimeout(() => {
          probeTimerRef.current = null;
          const later = activeRef();
          if (!later) return;

          // (1) hard recovery 가 엘리먼트를 새로 만들었다 — 그쪽 복구를 방해하지 않는다.
          if (audioGenerationRef.current !== beforeGeneration) return;
          // (2) crossfade 로 활성 엘리먼트가 바뀌었거나 remount 됐다 — 다른 대상이다.
          if (later !== beforeEl) return;
          // (3) 곡이 넘어갔다 — 새 곡이 도는 중이므로 절대 되감지 않는다.
          const st = usePlayerStore.getState();
          if ((st.queue[st.index]?.id ?? null) !== beforeTrack) return;
          // (4) 실제로 위치가 움직였다 — 멀쩡히 재생 중이다.
          if (later.currentTime > beforeCt + 0.1) return;

          reloadAndPlay(later);
        }, 1_500);
        return;
      }

      // paused 로 굳었거나 소리가 난 적이 없다 — 즉시 복구를 건다.
      reloadAndPlay(audio);
    }
    window.addEventListener('offline', onOffline);
    window.addEventListener('online', onOnline);
    return () => {
      window.removeEventListener('offline', onOffline);
      window.removeEventListener('online', onOnline);
      // 언마운트/activeIdx 전환 시 남은 probe 타이머를 반드시 끊는다.
      if (probeTimerRef.current !== null) {
        window.clearTimeout(probeTimerRef.current);
        probeTimerRef.current = null;
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeIdx]);

  // 0102 — 플레이리스트 청취 조회수 누적 (10분 = 1 view, 컨텍스트 단위 합산)
  const pvCtxKeyRef = useRef<string | null>(null);
  const pvSecondsRef = useRef(0);
  const pvRecordedRef = useRef(false);
  const pvLastTimeRef = useRef(0);

  useEffect(() => {
    if (!current || !playable || !playing) return;
    if (startedTrackIdRef.current === current.id) return;
    startedTrackIdRef.current = current.id;
    milestoneSentRef.current = false;
    usePlaybackHealthStore.getState().incTodayPlay();
    void trackStream({
      user_id: userId,
      track_id: current.id,
      playlist_id: playlist?.id ?? null,
      listened_seconds: 0,
      completed: false,
      event_type: 'start',
      // 0089 — 플레이어 볼륨/뮤트 (volume=0 도 muted 로 분류됨)
      player_volume: volume,
      player_muted: volume === 0,
    });
    // ALGO-2A — v2 shadow (flag OFF 기본 · fire-and-forget · v1 무관)
    void safeRecordStreamV2({ trackId: current.id, eventType: 'play_started', playlistId: playlist?.id ?? null, volume, muted: volume === 0 });
    // AI 큐레이션 behavior — play 이벤트(정산 stream_events 와 분리). 카탈로그 플리에서만.
    if (playlistContext?.type === 'catalog') {
      void recordPlayEvent({ trackId: current.id, playlistId: playlistContext.id, eventType: 'play', duration: current.duration ?? null, anonId: getAnonymousId() });
    }
    // X4.3 — playback_events_v2 play_start (parallel layer, fit_score 영향 없음)
    pev2MilestonesRef.current = { track: current.id, sent: new Set() };
    // X4.3.1 — 같은 session 에서 동일 track 2번째 이상이면 replay 별도 emit
    const priorStarts = pev2StartedTracksRef.current.get(current.id) ?? 0;
    pev2StartedTracksRef.current.set(current.id, priorStarts + 1);
    void logPlaybackEventV2({
      trackId: current.id, eventType: 'play_start',
      sessionId: pev2SessionRef.current,
      trackDurationSeconds: current.duration ?? undefined,
      playlistId: playlist?.id ?? undefined,
      volume, muted: volume === 0,
      anonymousId: getAnonymousId(),
    });
    if (priorStarts > 0) {
      // 같은 session 내 2번째 이상 재생 → replay 이벤트 (milestone 아니라 중복 제한 없음)
      void logPlaybackEventV2({
        trackId: current.id, eventType: 'replay',
        sessionId: pev2SessionRef.current,
        trackDurationSeconds: current.duration ?? undefined,
        playlistId: playlist?.id ?? undefined,
        volume, muted: volume === 0,
        anonymousId: getAnonymousId(),
        evidence: { replay_count: priorStarts + 1 },
      });
    }
    // playlistContext/volume 의도적 제외 — stream start 는 트랙 시작 시만 트리거 (volume 변경마다 X)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [current?.id, playable, playing, userId, playlist?.id, current]);

  // X4.3 — 25/50/75/complete milestone (percentage 기반)
  useEffect(() => {
    if (!current || !playable || !playing) return;
    if (!duration || !Number.isFinite(duration) || duration < 1) return;
    if (startedTrackIdRef.current !== current.id) return;
    if (pev2MilestonesRef.current.track !== current.id) return;

    const pct = (currentTime / duration) * 100;
    const sent = pev2MilestonesRef.current.sent;
    const fireMilestone = (eventType: 'play_25' | 'play_50' | 'play_75' | 'play_complete', threshold: number) => {
      if (pct < threshold || sent.has(eventType)) return;
      sent.add(eventType);
      void logPlaybackEventV2({
        trackId: current.id, eventType,
        sessionId: pev2SessionRef.current,
        listenedSeconds: Math.floor(currentTime),
        trackDurationSeconds: duration,
        completionPercent: Math.min(100, Math.round(pct * 10) / 10),
        volume, muted: volume === 0,
        playlistId: playlist?.id ?? undefined,
        anonymousId: getAnonymousId(),
      });
    };
    fireMilestone('play_25', 25);
    fireMilestone('play_50', 50);
    fireMilestone('play_75', 75);
    fireMilestone('play_complete', 90);
  }, [currentTime, current, duration, playable, playing, playlist?.id, volume]);

  // X4.3 — volume_low / muted 이벤트 (재생 중에만)
  const pev2VolumeStateRef = useRef<{ track: string | null; lowSent: boolean; mutedSent: boolean }>(
    { track: null, lowSent: false, mutedSent: false }
  );
  useEffect(() => {
    if (!current || !playing) return;
    if (pev2VolumeStateRef.current.track !== current.id) {
      pev2VolumeStateRef.current = { track: current.id, lowSent: false, mutedSent: false };
    }
    if (volume === 0 && !pev2VolumeStateRef.current.mutedSent) {
      pev2VolumeStateRef.current.mutedSent = true;
      void logPlaybackEventV2({
        trackId: current.id, eventType: 'muted',
        sessionId: pev2SessionRef.current,
        volume, muted: true,
        playlistId: playlist?.id ?? undefined,
        anonymousId: getAnonymousId(),
      });
    } else if (volume > 0 && volume < 0.1 && !pev2VolumeStateRef.current.lowSent) {
      pev2VolumeStateRef.current.lowSent = true;
      void logPlaybackEventV2({
        trackId: current.id, eventType: 'volume_low',
        sessionId: pev2SessionRef.current,
        volume, muted: false,
        playlistId: playlist?.id ?? undefined,
        anonymousId: getAnonymousId(),
      });
    }
    // current 전체는 의도적 제외 — id 변경만 트리거
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [volume, current?.id, playing, playlist?.id]);

  useEffect(() => {
    if (!current || milestoneSentRef.current) return;
    // 실제 재생 중 + 재생 가능 + 이 트랙에 대해 start 이벤트가 발화된 경우에만 집계.
    // (세션 복원 seek 로 currentTime 이 30 을 넘긴 채 정지 상태인 경우 오집계 방지)
    if (!playable || !playing) return;
    if (startedTrackIdRef.current !== current.id) return;
    if (currentTime >= 30) {
      milestoneSentRef.current = true;
      void trackStream({
        user_id: userId,
        track_id: current.id,
        playlist_id: playlist?.id ?? null,
        listened_seconds: Math.floor(currentTime),
        completed: false,
        event_type: 'milestone_30s',
        player_volume: volume,
        player_muted: volume === 0,
      });
      // ALGO-2A — v2 shadow play_30s (fire-and-forget)
      void safeRecordStreamV2({ trackId: current.id, eventType: 'play_30s', playlistId: playlist?.id ?? null, volume, muted: volume === 0, listenedSeconds: Math.floor(currentTime) });
    }
    // volume 의도적 제외 — milestone 은 30초 도달 시만 1회 트리거 (볼륨 변경마다 재계산 X)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentTime, current, userId, playlist?.id, playable, playing]);

  useEffect(() => {
    if (!current) return;
    if (recentSentRef.current === current.id) return;
    if (currentTime >= 15) {
      recentSentRef.current = current.id;
      void pushRecentlyPlayed(current.id, userId, Math.floor(currentTime));
    }
  }, [currentTime, current, userId]);

  // ALGO-2A — v2 shadow heartbeat (10s interval, flag OFF/세션없음 시 no-op, cleanup 필수)
  useEffect(() => {
    const tid = current?.id;
    if (!tid) return;
    const iv = window.setInterval(() => {
      const a = activeRef();
      const vol = a ? a.volume : volume;
      void safeHeartbeatV2({
        trackId: tid,
        position: a?.currentTime ?? 0,
        playing: usePlayerStore.getState().playing,
        volume: vol,
        muted: (a?.muted ?? false) || vol === 0,
      });
    }, 10000);
    return () => window.clearInterval(iv);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [current?.id]);

  useEffect(() => {
    if (!current || !playable || !playing) return;
    if (currentTime < 5) return;
    void saveContinueListening(
      current.id,
      currentTime,
      Number.isFinite(duration) ? duration : null,
      userId,
    );
  }, [currentTime, current, playable, playing, duration, userId]);

  /* ---------- track sync + play/pause 통합 ---------- */
  // 한 번에 처리해서 src 중복 재할당 / play() AbortError 캐스케이드 방지.
  // - 트랙 변경: pause → src = url → load() → canplay 이벤트에서 자동 play (playing=true 면)
  // - 같은 트랙 + playing 토글: play() or pause() 만
  const lastTrackIdRef = useRef<string | null>(null);
  useEffect(() => {
    const audio = activeRef();
    if (!audio || !current) return;

    // 스킵 판정: 현재 트랙으로 바뀌었으면 직전 트랙을 1회 평가 (재생불가 새 트랙으로
    // 바뀌어 아래에서 early-return 되더라도 직전 스킵을 놓치지 않도록 최상단에서 처리).
    const skipOutgoing = prevTrackIdForSkipRef.current;
    if (skipOutgoing !== current.id) {
      if (skipOutgoing) evaluateSkip(skipOutgoing);
      prevTrackIdForSkipRef.current = current.id;
    }

    // 세션 내 이미 재생 실패(DECODE/SRC_NOT_SUPPORTED)로 확정된 트랙 →
    // 자동으로 다음 곡으로 넘기지 않고 현재 곡에서 정지(에러 표시). 재생 실패는 "곡 종료"가 아니다.
    // (플레이리스트 전체가 자동 스킵되며 토스트가 쌓이던 문제 차단)
    if (playing && isTrackFailed(current.id)) {
      // 이 기기에서 안 열리는 곡이다. 여기서 멈추면 그 곡이 들어간 플레이리스트가
      // 통째로 재생 불가로 보인다 — 805곡짜리 목록이 한 곡 때문에 죽었다.
      // 멈추는 대신 다음 곡으로 넘긴다.
      const failedId = current.id;
      if (recordFailureSkip(failedId)) {
        console.warn('[audio] 반복 실패로 앱에서 제외', {
          id: failedId, title: current.title, skips: BLOCK_AFTER_SKIPS,
        });
      }
      breadcrumb('skip-failed-track', {
        track: failedId, skips: failureSkipCount(failedId),
      });
      next({ cause: 'skip_error' });
      return;
    }

    if (!playable) {
      // audio_url 누락/형식 이상 → 자동 스킵 금지. 재생 시도 중이면 정지 + 에러 표시.
      if (playing) {
        setErrored(true);
        pause();
      }
      return;
    }

    const trackChanged = lastTrackIdRef.current !== current.id;
    if (trackChanged) {
      if (import.meta.env.DEV) {
        // 진단용 공식 포맷 ([audio] = 재생 직전 상태 스냅샷)
         
        console.log('[audio]', {
          id: current.id,
          title: current.title,
          audio_url: current.audio_url,
          playable,
        });
        console.debug('[Player] track change', {
          from: lastTrackIdRef.current,
          to: current.id,
          url: current.audio_url,
          activeIdx,
        });
      }
      perfMark('currentTrack');
      breadcrumb('track-change', {
        from: lastTrackIdRef.current ?? '—', to: current.id, activeIdx, crossfading,
      });
      lastTrackIdRef.current = current.id;
      cancelCrossfade();
      setCurrentTime(0);
      setDuration(0);

      // 1) 이전 src 의 play 프로미스 abort
      recordPauseRequest('PLAYER_STOP', audio, getAudioObjectId(audio));
      audio.pause();
      // 2) 새 src 적용
      // 오프라인 캐시가 준비돼 있으면 로컬 object URL, 아니면 원본 네트워크 URL.
      // 동기 조회만 한다 — 트랙 전환 hot path 에 await 를 넣지 않는다.
      perfMark('srcResolve');
      const playbackSrc = playbackSrcFor(current.audio_url);
      perfMark('srcResolved');
      perfMeta({ 캐시본: playbackSrc !== current.audio_url });
      if (import.meta.env.DEV) {
        console.debug('[Player] src set', { id: current.id, url: current.audio_url, cached: playbackSrc !== current.audio_url, readyState_before: audio.readyState, networkState_before: audio.networkState });
      }
      // 이 호출이 진행 중이던 로드를 취소한다 → 직전 요소에 ABORTED 가 난다.
      // 어떤 전환이 그것을 유발했는지 보려면 여기가 기록되어야 한다.
      perfMark('srcSet');
      breadcrumb('src-set', {
        track: current.id, srcId: safeUrlId(playbackSrc),
        cached: playbackSrc !== current.audio_url, activeIdx,
      });
      audio.src = playbackSrc;
      // 3) load() 는 playing=true 일 때만 호출 — preload="metadata" 와 결합해
      //    사용자 의도 없는 자동 fetch / preload 에러 toast 폭주 차단 (0077-hotfix)
      clearMetaTimer();
      if (playing) {
        perfMark('load');
        breadcrumb('load', { track: current.id, activeIdx });
        try { audio.load(); } catch { /* noop */ }
        // 재생은 onCanPlay 에서 건다.
        //
        // 한 번 load() 직후 바로 play() 를 걸어봤다가 되돌렸다. 같은 엘리먼트에
        // immediate 와 canplay 두 경로가 겹쳐 들어가고, 둘 다 ensureSinkReady 를
        // await 한 뒤 play() 를 부른다. readyState=0 에서 시작한 쪽이 뒤늦게
        // 돌아오면 이미 다음 트랙으로 바뀐 엘리먼트를 건드린다.
        // 실기기에서 첫 곡 이후 진행이 멈추고 다음 플레이리스트가 재생되지
        // 않았다. 제스처 창 문제는 다른 방법으로 풀어야 한다.
        // 메타데이터 로딩 타임아웃 — duration 0:00 고착을 재생 불가로 처리.
        // 시간 선택 이유는 META_TIMEOUT_MS 참고. onLoadedMetadata 에서 해제.
        const trackId = current.id;
        metaTimerRef.current = window.setTimeout(() => {
          const a = activeRef();
          const dur = a?.duration;
          if (usePlayerStore.getState().queue[usePlayerStore.getState().index]?.id === trackId
              && (!a || !Number.isFinite(dur) || (dur ?? 0) <= 0)) {
             
            console.warn('[audio] metadata timeout — duration 0:00, 재생 불가 처리', {
              id: trackId, title: current.title, src: a?.currentSrc,
              readyState: a?.readyState, networkState: a?.networkState,
              timeoutMs: META_TIMEOUT_MS,
            });
            usePlaybackHealthStore.getState().reportPlaybackError('META_TIMEOUT');
            // X6.67 — 매장 무인환경에서는 무음 (사용자 보이지 않음) → Sentry alert.
            if (businessMode) {
              void captureBusinessError(new Error('META_TIMEOUT'), 'player.meta_timeout', {
                trackId, title: current.title,
                audioUrl: current.audio_url,
                readyState: a?.readyState, networkState: a?.networkState,
                queueLength: usePlayerStore.getState().queue.length,
              });
            }
            // 매장 모드에서는 정지하지 않는다 — 느린 회선에서 늦게 도착하는 곡까지
            // "재생 불가" 로 굳혀 무음이 몇 시간씩 이어졌다(화정점). 받아둔 곡이 있으면
            // 그 곡으로 넘어가고, 없으면 사다리가 처리한다.
            if (!shouldStopOnLoadFailure({ businessMode: useBusinessStore.getState().businessMode })) {
              void jumpToCachedTrack('meta_timeout');
              return;
            }
            setErrored(true);
            pause();
          }
        }, META_TIMEOUT_MS);
      }
      audio.currentTime = 0;
      audio.volume = volume;

      // 다른(next-preload) audio 는 정지 + src 해제
      const other = nextRef();
      if (other) {
        recordPauseRequest('INACTIVE_AUDIO', other, getAudioObjectId(other));
        other.pause();
        other.removeAttribute('src');
        // src 를 지우는 것만으로는 media element load algorithm 이 돌지 않는다 —
        // element 는 직전 리소스(디코딩 버퍼 포함, 매장 음원 약 4.6MB)를 다음
        // preload 까지 그대로 붙들고 있다. load() 가 그걸 실제로 놓게 한다.
        // Android 10 같은 저메모리 기기에서는 그 한 곡분이 아깝다.
        //
        // 이게 지금까지 안전하지 않았던 이유: load() 는 emptied 를 발생시키고,
        // 그 핸들러가 슬롯을 구분하지 않아 활성 재생 중에 audioActive 를 꺼뜨렸다.
        // 위에서 false 전이를 활성 슬롯으로 한정했으므로 이제 안전하다.
        try { other.load(); } catch { /* noop */ }
      }

      // playing=true 면 canplay 이벤트에서 자동 play 호출됨 (onCanPlay)
      return;
    }

    // 같은 트랙 — playing 토글만 동기화
    if (playing) {
      if (audio.paused) {
        if (import.meta.env.DEV) console.debug('[Player] play() resume', { id: current.id, readyState: audio.readyState, currentSrc: audio.currentSrc });
        void attemptPlay(audio, 'resume');
      }
    } else {
      recordPauseRequest('PLAYER_STOP', audio, getAudioObjectId(audio));
      audio.pause();
      const other = nextRef();
      if (other && !other.paused) {
        recordPauseRequest('INACTIVE_AUDIO', other, getAudioObjectId(other));
        other.pause();
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [current?.id, playable, playing, queue.length, activeIdx, audioGeneration]);

  /* ---------- 진단: activeIdx / crossfading 을 볼륨 추적기에 전달 ---------- */
  // crossfading 과 activeIdx 는 이 컴포넌트의 로컬 state 라 밖에서 볼 수 없다.
  // 추적기가 "이 볼륨 쓰기가 crossfade 중에 일어났는가" 를 판정하려면 필요하다.
  // 읽어서 넘기기만 한다 — 재생·볼륨 동작에는 관여하지 않는다.
  useEffect(() => {
    publishPlayerDiagState({ activeIdx, crossfading, storeVolume: volume });
  }, [activeIdx, crossfading, volume]);

  /* ---------- 볼륨 동기화 ---------- */
  useEffect(() => {
    if (crossfading) return; // crossfade 중엔 rAF 가 직접 제어
    if (audioARef.current) audioARef.current.volume = activeIdx === 0 ? volume : 0;
    if (audioBRef.current) audioBRef.current.volume = activeIdx === 1 ? volume : 0;
    // Phase 3-1 — invariant: crossfade 아닌 상태에서 inactive audio 는 paused 여야 함.
    // completeSwap 은 old-active 를 이미 pause 하지만, cancelCrossfade / seek race /
    // browser 자체 resume 등으로 inactive 가 재생 중이면 이중 재생 발생.
    const a = audioARef.current;
    const b = audioBRef.current;
    const inactive = activeIdx === 0 ? b : a;
    if (inactive && !inactive.paused) {
      audioDebugWarn('[audio:engine:invariant]', {
        activeIdx,
        activePaused: (activeIdx === 0 ? a : b)?.paused,
        inactivePaused: inactive.paused,
        activeVolume: (activeIdx === 0 ? a : b)?.volume,
        inactiveVolume: inactive.volume,
        crossfadeInProgress: crossfading,
      });
      recordPauseRequest('INVALID_STATE_GUARD', inactive, getAudioObjectId(inactive));
      try { inactive.pause(); } catch { /* noop */ }
    }
  }, [volume, activeIdx, crossfading]);

  /* ============================================
   * X6.63 — visibility/online resume + 매장 heartbeat
   * ----------------------------------------------
   * iOS Safari / mobile background → 앱 복귀 시 HTMLAudioElement.paused=true
   * 인데 playerStore.playing=true 인 경우 자동 무음. 사용자 별도 클릭 필요.
   * → visibilitychange / online / pageshow / focus 시 active audio 자동 resume.
   *
   * 매장모드 추가 보호: 30초마다 heartbeat 로 playing=true 인데 audio.paused
   * 인 케이스 감지해 resume 시도. (이벤트가 안 발화되는 silent suspend 대비)
   * ============================================ */
  useEffect(() => {
    const tryResume = (reason: string) => {
      const audio = activeRef();
      if (!audio) return;
      const st = usePlayerStore.getState();
      if (!st.playing) return;            // 사용자 의도적 일시정지
      if (!audio.src) return;             // src 미설정 (track sync effect 가 처리)

      // X6.79 — 재생 중이지만 무음(volume=0 또는 muted) 케이스 자동 복원.
      // 매장 2-3곡 후 silent 버그 대응: crossfade swap race / OS background
      // suspend 후 volume 이 0 으로 남는 케이스 모두 흡수.
      const storeVol = st.volume;
      if (storeVol > 0) {
        if (audio.muted) {
          console.warn('[player] silent silence detected — unmute', { reason, id: st.queue[st.index]?.id });
          audio.muted = false;
        }
        // volume === 0 만 보던 것을 "설정값과 어긋나면" 으로 넓혔다.
        // crossfade 가 중간에 끊기면 audio.volume 이 0 이 아니라 0.2 같은 값으로 남는다.
        // 그러면 소리가 아주 작게 계속 나오고, 슬라이더는 100% 를 가리킨다 —
        // 사용자 눈에는 "볼륨이 너무 작다" 로만 보인다.
        if (!crossfading && Math.abs(audio.volume - storeVol) > 0.01) {
          console.warn('[player] 볼륨이 설정값과 다름 — 복구', {
            reason, id: st.queue[st.index]?.id, actual: audio.volume, restored: storeVol,
          });
          audio.volume = storeVol;
        }
      }

      if (!audio.paused) return;          // 이미 재생 중 (위 무음 복원만 수행)

      console.info('[player] auto-resume', { reason, id: st.queue[st.index]?.id });
      const p = observePlay(audio.play(), 'auto-resume', audio);
      if (p && typeof p.catch === 'function') {
        p.catch((e) => {

          console.warn('[player] auto-resume failed', { reason, err: e instanceof Error ? e.message : String(e) });
        });
      }
    };
    // X6.88 — stuck crossfade 감지 + 강제 완료.
    // visibility/focus/pageshow/heartbeat 진입 시 양쪽 audio 동시 재생이면 즉시 swap.
    // rAF stall (hidden tab throttle) 로 fade 가 멈춰서 2곡 동시 들리는 케이스 차단.
    const recoverStuckCrossfade = (trigger: string) => {
      const a = audioARef.current;
      const b = audioBRef.current;
      const bothAudible = !!(a && !a.paused && b && !b.paused);
      if (bothAudible && forceCompleteCrossfadeRef.current) {
        console.warn('[player] stuck crossfade recovered', { trigger });
        forceCompleteCrossfadeRef.current(`stuck_${trigger}`);
      }
    };

    const onVis = () => {
      if (document.visibilityState === 'visible') {
        console.info('[player] visibility resume');
        recoverStuckCrossfade('visibility');
        tryResume('visibility');
        checkAudioHealth('visibilitychange');
        // Phase 4-1 — visibility 복귀 시 Recovery Manager 도 함께 진입.
        void recoverAudioRef.current?.('visibility-resume', { source: 'visibilitychange' });
      }
    };
    const onOnline = () => {
      tryResume('online');
      checkAudioHealth('online');
      // Phase 4-1 — network 복귀 시 Recovery Manager 진입.
      void recoverAudioRef.current?.('network-resume', { source: 'online' });
    };
    const onPageShow = (e: PageTransitionEvent) => {
      if (e.persisted) {
        recoverStuckCrossfade('pageshow');
        tryResume('pageshow');
        checkAudioHealth('pageshow');
        void recoverAudioRef.current?.('visibility-resume', { source: 'pageshow' });
      }
    };
    const onFocus = () => {
      recoverStuckCrossfade('focus');
      tryResume('focus');
      checkAudioHealth('focus');
      void recoverAudioRef.current?.('visibility-resume', { source: 'focus' });
    };

    document.addEventListener('visibilitychange', onVis);
    window.addEventListener('online', onOnline);
    window.addEventListener('pageshow', onPageShow);
    window.addEventListener('focus', onFocus);

    // 매장모드 heartbeat — 30초마다 silent suspend 감지 + 복구 + stuck crossfade 감지
    let heartbeatId: number | null = null;
    if (businessMode) {
      heartbeatId = window.setInterval(() => {
        tryResume('heartbeat');
        recoverStuckCrossfade('heartbeat');
      }, 30_000);
    }

    // X6.66 — track-id 기반 Map/Set 1시간마다 prune (24h+ 매장 무중단 누적 차단).
    // 일반 사용자는 1세션이 짧아 불필요 → 매장 모드 한정.
    // 실패 명단 만료 정리는 **모든 모드**에서 돈다. 매장모드에만 걸어두니
    // 일반 사용자는 앱을 껐다 켜기 전까지 명단이 비지 않았다 — 홈 플레이리스트가
    // 계속 같은 자리에서 멈추던 원인 중 하나.
    const failedPruneId = window.setInterval(() => {
      pruneFailedTracks();
    }, 60_000);

    let pruneId: number | null = null;
    if (businessMode) {
      pruneId = window.setInterval(() => {
        const a = truncateMapOldest(pev2StartedTracksRef.current, MAX_TRACK_HISTORY);
        const b = truncateMapOldest(networkRetriedRef.current, MAX_TRACK_HISTORY);
        if (a + b > 0) {
          console.info('[player] track-history prune', { started: a, network: b, failed: failedTrackCount() });
        }
      }, 60 * 60 * 1000); // 1h
    }

    return () => {
      window.clearInterval(failedPruneId);
      document.removeEventListener('visibilitychange', onVis);
      window.removeEventListener('online', onOnline);
      window.removeEventListener('pageshow', onPageShow);
      window.removeEventListener('focus', onFocus);
      if (heartbeatId !== null) window.clearInterval(heartbeatId);
      if (pruneId !== null) window.clearInterval(pruneId);
    };
    // activeRef 는 ref function (안정), businessMode 변경 시만 heartbeat 재설정
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [businessMode]);

  /* ============================================
   * BRAND-PLAYER-SELF-HEAL-1 — 무인 매장 정지 자동 복구 워치독
   * ============================================
   * Phase 3-2 health monitor 는 `active-stalled` 를 이미 감지하지만 **이벤트 기반**이라,
   * 오디오가 진짜로 멈춰서 timeupdate 가 끊기면 재평가할 계기 자체가 사라진다.
   * (`waiting` 이 한 번 튀고 네트워크가 안 돌아오는 경우가 정확히 이 사각지대다 —
   *  그 순간엔 아직 정지 2.5초가 안 돼서 아무것도 안 잡히고, 이후엔 아무도 다시 안 본다.)
   * 서버는 stalled 로 보고 알림까지 띄우는데 매장 화면은 가만히 있는 상태가 여기서 나온다.
   *
   * 그래서 매장 모드에서만 3초 tick 으로 재생 위치를 직접 확인하고, 정지가 이어지면
   * 사다리를 올라간다: 8초 nudge → 20초 reload → 35초 skip (stallWatchdog.ts).
   * 곡이 바뀌면 처음부터 다시 — 네트워크가 죽어 있어도 포기하지 않고, 돌아오면 저절로 낫는다.
   *
   * 일반 청취자에게는 interval 자체가 생성되지 않는다(동작 변화 0).
   */
  const stallProgressRef = useRef<{ trackId: string | null; ct: number; ts: number }>({
    trackId: null, ct: 0, ts: 0,
  });
  const stallLastActionRef = useRef<StallAction>('none');
  /**
   * 연속으로 "한 마디도 못 듣고" 넘긴 곡 수.
   * 곡이 바뀌어도 초기화하지 않는다 — 바로 그 초기화 때문에 사다리 마지막 칸에
   * 도달하지 못했다(숙대점 2026-09-13, 71분간 skip 74회 전부 playedSeconds=0).
   * 실제로 재생 위치가 움직이면(= 소리가 났으면) 그때 0 으로 되돌린다.
   */
  const fruitlessSkipsRef = useRef(0);
  /** 직전 틱에 자동재생이 막혀 있었는가 — 풀리는 순간 정지 시계를 되감는다. */
  const wasAutoplayBlockedRef = useRef(false);
  /** 아이폰 웹에서 페이지 재시작 대신 사다리를 되감은 횟수(소리가 나면 0). */
  const gestureRewindsRef = useRef(0);

  /**
   * 서버 보고용 진행 기준점. 곡이 바뀌면 옮기되 **진행으로 세지 않는다.**
   * 이걸 곡 전환으로 갱신하던 것이 2026-09-15 무음 27분을 서버에서 가린 원인이다.
   */
  const progressAnchorRef = useRef<ProgressAnchor>({ trackId: null, ct: 0 });

  /** 얼었다는 보고를 서버로 보낸 마지막 시각. 서버 쓰기를 유계로 묶는다. */
  const lastFrozenReportAtRef = useRef(-Infinity);
  /**
   * 사다리가 게이트에 막혀 있다는 보고를 서버로 보낸 마지막 시각.
   * lastFrozenReportAtRef 와 따로 두는 이유: 둘은 서로 다른 사건이다. 게이트에 막힌
   * 정지는 audio_frozen 이 한 번도 안 뜨는 경우가 있고(화정점 2026-10-05), 그러면
   * 같은 시계를 쓰면 한쪽이 다른 쪽을 영구히 가린다.
   */
  const lastGateReportAtRef = useRef(-Infinity);
  /**
   * 상태 재동기화를 마지막으로 적용한 시각. 유계로 묶는 이유는 안전이다 —
   * 어떤 경로가 playing 을 다시 false 로 되돌리면 tick 마다 싸우게 되는데,
   * 그러면 복구가 아니라 진동이 된다. 60초 바닥을 두면 진동 대신 기록이 남는다.
   */
  const lastDesyncResyncAtRef = useRef(-Infinity);

  /**
   * HARD RECOVERY 실행 — 죽은 엘리먼트를 버리고 새 세대를 만든다.
   *
   * 페이지 리로드보다 파급이 훨씬 작다: 큐·세션·스케줄러·로그인 상태가 전부 남고,
   * 리로드 직후 자동재생 차단에 걸릴 위험도 없다. 큐는 손대지 않으므로 지금 곡을
   * 처음부터 다시 튼다.
   */
  const runHardResetRef = useRef<() => void>(() => {});
  runHardResetRef.current = () => {
    const a = audioARef.current;
    const b = audioBRef.current;
    const gen = audioGenerationRef.current;
    recordFlightEvent('HARD_RECOVERY_TRIGGERED', {
      el: a, audioElementId: a ? getAudioObjectId(a) : null,
      extra: { fromGeneration: gen, fruitlessSkips: fruitlessSkipsRef.current },
    });
    // 정지 직전 기록을 서버로 — 자동 복구에 성공해도 원인 분석은 계속돼야 한다.
    flushFlightRecorderRef.current('hard_recovery', `gen${gen}`);

    // 옛 콜백이 새 세대를 건드리지 못하게 진행 중인 crossfade/타이머부터 끊는다.
    try { cancelCrossfade(); } catch { /* noop */ }
    try { clearMetaTimer(); } catch { /* noop */ }
    preloadedNextIdRef.current = null;

    for (const [slot, el] of [['A', a], ['B', b]] as const) {
      if (!el) continue;
      recordFlightEvent('HARD_RECOVERY_ELEMENT_DESTROY', {
        el, audioElementId: getAudioObjectId(el), extra: { slot },
      });
      recordPauseRequest('COMPONENT_CLEANUP', el, getAudioObjectId(el));
      // pause → src 제거 → load(). 브라우저가 붙잡고 있던 미디어 리소스를 실제로 놓는다.
      disposeAudioElement(el);
    }

    // 새 엘리먼트에 src 를 다시 꽂게 트랙 전환 기준점을 지운다(큐는 그대로).
    lastTrackIdRef.current = null;
    hardResetAtRef.current = performance.now();
    hardResetDoneRef.current = true;
    setAudioGeneration((g) => g + 1);
  };

  // 새 세대가 실제로 마운트됐을 때 기록. generation 0(최초 마운트)은 제외한다.
  useEffect(() => {
    if (audioGeneration === 0) return;
    recordFlightEvent('HARD_RECOVERY_ELEMENT_CREATED', {
      el: audioARef.current,
      audioElementId: audioARef.current ? getAudioObjectId(audioARef.current) : null,
      extra: { generation: audioGeneration },
    });
  }, [audioGeneration]);

  useEffect(() => {
    if (!businessMode) return;

    const tick = () => {
      // 29 — **이 줄이 이 티커의 유일한 셸 인터페이스다.**
      //
      // Phase 28 failure matrix 의 I(Player timer loss)는 플레이어 내부 워치독이
      // 플레이어와 같은 실행 도메인에 있어 스스로를 감시할 수 없다는 문제였다.
      // 2026-09-15 14:06:16 숙대점에서 브랜드 heartbeat(60초)와 스트림
      // heartbeat(10초)가 동시에 멎었고, 같은 문서의 셸 폴러는 26분 38초 동안
      // 멀쩡히 돌았다. 그때 셸이 이 신호의 부재를 볼 수 있었다면 3분 안에
      // 알아챘을 것이다.
      //
      // 모듈 변수 한 줄 대입이다 — 렌더도, 네트워크도, 저장소 쓰기도 없다.
      // **엘리먼트가 없어도 찍는다.** 여기 아래 early return 뒤에 두면
      // "오디오가 잠깐 없는 상태" 가 "실행이 죽은 상태" 로 오인된다.
      notePlayerRuntimeAlive();

      const st = healthStateRef.current;
      const el = st.activeIdx === 0 ? audioARef.current : audioBRef.current;
      if (!el) return;

      const store = usePlayerStore.getState();
      const health = usePlaybackHealthStore.getState();
      const trackId = store.queue[store.index]?.id ?? null;
      const now = performance.now();
      const prog = stallProgressRef.current;
      const ct = el.currentTime;

      // 진행했거나 곡이 바뀌었으면 기준점을 갱신하고 사다리를 초기화한다.
      //
      // 25 — 진행 판정을 `|Δct| >= 0.01` 에서 **의미 있는 진행**으로 바꾼다.
      // 2026-09-15 숙대점: 얼어붙은 엘리먼트가 새 소스를 물 때마다 currentTime 이
      // 0 → 0.02 로 한 번 튀었고, 그 지터가 0.01 문턱을 넘어 매번 "진행했다" 로
      // 읽혔다. 그래서 fruitlessSkips 가 0 으로 리셋되어 26곡을 건너뛰고도
      // FRUITLESS_SKIP_LIMIT(3) 에 닿지 못했고, 사다리는 hard_reset 칸까지
      // **한 번도 올라가지 못했다.** 문턱은 이 프로젝트가 재접속 경로에서 이미
      // 쓰던 0.25초와 같다(mediaProgress.ts).
      const progressed = isMeaningfulProgress(prog.ct, ct);
      const trackChanged = prog.trackId !== trackId;

      // HARD RECOVERY 검증 — play() 가 resolve 됐다는 것만으로는 성공이 아니다.
      // 숙대점 장애가 바로 paused=false 인데 소리가 안 나던 상태였다.
      // 오직 **재생 위치가 실제로 움직였는가** 로만 판정한다.
      if (hardResetAtRef.current !== null) {
        const verdict = verifyHardReset({
          msSinceReset: now - hardResetAtRef.current,
          progressed,
        });
        if (verdict === 'success') {
          recordFlightEvent('HARD_RECOVERY_PROGRESS_CONFIRMED', {
            el, audioElementId: getAudioObjectId(el),
            extra: { generation: audioGenerationRef.current, ct },
          });
          recordFlightEvent('HARD_RECOVERY_SUCCESS', {
            el, audioElementId: getAudioObjectId(el),
            extra: { generation: audioGenerationRef.current },
          });
          hardResetAtRef.current = null;
          hardResetDoneRef.current = false;   // 다음 정지 구간에서 다시 쓸 수 있게
          fruitlessSkipsRef.current = 0;
        } else if (verdict === 'failure') {
          recordFlightEvent('HARD_RECOVERY_FAILURE', {
            el, audioElementId: getAudioObjectId(el),
            extra: { generation: audioGenerationRef.current, waitedMs: HARD_RESET_VERIFY_MS },
          });
          hardResetAtRef.current = null;      // 검증 종료 → 사다리가 마지막 칸으로 간다
        }
      }

      // 2026-11-28 이루밍 — 터치 대기가 풀리는 순간 정지 시계를 지금으로 옮긴다.
      // 막혀 있던 시간(23시간)이 그대로 남아 있어서, 직원이 화면을 누르자마자
      // 사다리가 곡 건너뛰기·페이지 재시작으로 직행했다("2~3초 나오고 끊긴다").
      // 막힘은 정지가 아니다 — 터치로 풀렸으면 사다리를 처음부터 다시 센다.
      const blockedNow = health.autoplayBlocked;
      if (wasAutoplayBlockedRef.current && !blockedNow) {
        stallProgressRef.current = { trackId, ct, ts: now };
        stallLastActionRef.current = 'none';
        stallRecoveryLevelRef.current = null;
        fruitlessSkipsRef.current = 0;
        hardResetDoneRef.current = false;
        hardResetAtRef.current = null;
        lastFreezeKindRef.current = 'NONE';
        wasAutoplayBlockedRef.current = false;
        return; // 이번 틱은 쉰다 — 아래 계산은 되감기 전 기준점(prog)을 쓴다.
      }
      wasAutoplayBlockedRef.current = blockedNow;
      // 막혀 있는 동안 시계는 그대로 둔다 — gate_blocked 진단이 막힌 시간을 보여 준다.

      if (progressed || trackChanged) {
        if (progressed) gestureRewindsRef.current = 0;
        // 실제로 소리가 났을 때만 헛skip 카운터를 푼다. 곡이 바뀐 것만으로는 풀지
        // 않는다 — skip 이 곡을 바꾸므로, 그러면 카운터가 영원히 0 에 머문다.
        if (progressed) {
          fruitlessSkipsRef.current = 0;
          // 소리가 정상으로 돌아왔으면 다음 정지 구간에서 hard reset 을 다시 쓸 수 있어야 한다.
          // 이걸 안 풀면 나중에 무관한 정지가 곧장 페이지 재시작으로 직행한다.
          hardResetDoneRef.current = false;
        }
        stallProgressRef.current = { trackId, ct, ts: now };
        stallLastActionRef.current = 'none';
        stallRecoveryLevelRef.current = null;
        lastFreezeKindRef.current = 'NONE';
        return;
      }

      // 21 — 사다리를 태우기 **전에** 정지의 모양을 한 번 남긴다.
      // 복구가 시작되면 상태가 바뀌어 원래 모양을 잃는다. 같은 정지 구간에서
      // 모양이 바뀔 때만 기록하므로 24시간 재생에서도 유계다(관측 전용).
      const freezeKind = classifyAudioFreeze({
        playing: store.playing,
        suppressed: store.scheduleSuppressed,
        autoplayBlocked: health.autoplayBlocked,
        crossfading: st.crossfading,
        paused: el.paused,
        ended: el.ended,
        readyState: el.readyState,
        errorCode: el.error ? el.error.code : null,
        stalledMs: now - prog.ts,
      });
      if (freezeKind !== lastFreezeKindRef.current) {
        lastFreezeKindRef.current = freezeKind;
        if (freezeNeedsRecovery(freezeKind)) {
          recordFlightEvent('AUDIO_FREEZE_CLASSIFIED', {
            el, audioElementId: getAudioObjectId(el),
            extra: {
              kind: freezeKind,
              timerOnly: requiresTimerDetection(freezeKind),
              stalledMs: Math.round(now - prog.ts),
              readyState: el.readyState,
              networkState: el.networkState,
              paused: el.paused,
            },
          });
          // 25 — 서버가 **즉시** 알게 한다.
          //
          // 예전에는 이 분류가 링버퍼 안에만 있다가 playback_stalled 업로드가
          // 일어날 때만 서버에 닿았다. 2026-09-15 숙대점 27분 무음 동안 서버가
          // 받은 것은 단 3건이었고, 그동안 heartbeat·progress·verified_seconds·
          // incident detector 는 전부 "정상" 이라고 답했다. 얼어붙었다는 사실만은
          // 늦지 않게 서버에 도착해야 한다.
          //
          // 유계: 정지 구간당 1회 + FROZEN_REPORT_MIN_INTERVAL_MS 바닥.
          // 얼었다 풀렸다를 반복해도 heartbeat(60초)보다 잦아지지 않는다.
          if (now - lastFrozenReportAtRef.current >= FROZEN_REPORT_MIN_INTERVAL_MS) {
            lastFrozenReportAtRef.current = now;
            beaconPlaybackDiagnostic('audio_frozen', {
              reason: 'self_heal',
              playerMode: 'brand',
              context: {
                kind: freezeKind,
                build: pageBuildHash(),
                playerInstanceId: getPlayerInstanceId(),
                trackId,
                audioGeneration: audioGenerationRef.current,
                currentTime: Math.round(el.currentTime * 1000) / 1000,
                paused: el.paused,
                readyState: el.readyState,
                networkState: el.networkState,
                errorCode: el.error ? el.error.code : null,
                stalledMs: Math.round(now - prog.ts),
                timerOnly: requiresTimerDetection(freezeKind),
                fruitlessSkips: fruitlessSkipsRef.current,
                online: typeof navigator === 'undefined' ? null : navigator.onLine,
                visibility: typeof document === 'undefined' ? null : document.visibilityState,
              },
            });
          }
        }
      }

      const stallInput = {
        businessMode: true,
        playing: store.playing,
        paused: el.paused,
        ended: el.ended,
        crossfading: st.crossfading,
        suppressed: store.scheduleSuppressed,
        autoplayBlocked: health.autoplayBlocked,
        subscriptionBlocked: health.subscriptionBlocked,
        stalledMs: now - prog.ts,
        fruitlessSkips: fruitlessSkipsRef.current,
        hardResetDone: hardResetDoneRef.current,
        hardResetMsAgo: hardResetAtRef.current === null ? null : now - hardResetAtRef.current,
        // 회선이 끊긴 동안에는 페이지를 다시 띄우지 않는다(offline_hold).
        // IndexedDB 에 받아둔 곡으로 버티고 있을 수 있고, 리로드 직후에는 자동재생이
        // 막힐 수 있다 — 회선 없음과 재생 죽음은 다른 사건이다.
        online: typeof navigator === 'undefined' ? true : navigator.onLine !== false,
      };
      const action = resolveStallAction(stallInput);

      // GATE-TRACE — 정지가 문턱을 넘었는데도 사다리가 안 움직이면 **왜** 인지 남긴다.
      //
      // 화정점 2026-10-05 16:50:44~: 재생 위치가 15초에 박힌 채 22분이 지났는데
      // playback_stalled·audio_frozen·Flight Recorder flush 가 전부 0건이었다.
      // 사다리는 8초면 첫 칸에 올라야 하므로 게이트 중 하나가 계속 참이었다는 뜻인데,
      // 그 값들(playing·suppressed·autoplayBlocked…)은 클라이언트 메모리에만 있어
      // 서버에서 원인을 특정할 수 없었다. 그 공백을 메운다.
      //
      // 판정에는 개입하지 않는다 — explainStallGate 는 순수 함수이고, 이 블록은
      // 아래 early return 을 그대로 통과시킨다. beacon 이라 정지 직후에도 도착한다.
      // 유계: FROZEN_REPORT_MIN_INTERVAL_MS(60초) 바닥 — heartbeat 보다 잦아지지 않는다.
      if (
        action === 'none'
        && stallInput.stalledMs >= NUDGE_AFTER_MS
        && now - lastGateReportAtRef.current >= FROZEN_REPORT_MIN_INTERVAL_MS
      ) {
        lastGateReportAtRef.current = now;
        beaconPlaybackDiagnostic('playback_stalled', {
          reason: 'self_heal',
          // 이 파일의 기존 playback_stalled 행과 같은 값을 쓴다(쿼리 일관성).
          // 이 컬럼은 store/brand 를 가르는 근거로 쓸 수 없다 — context.path 를 본다.
          playerMode: 'store',
          context: {
            kind: 'gate_blocked',
            gate: explainStallGate(stallInput),
            build: pageBuildHash(),
            playerInstanceId: getPlayerInstanceId(),
            trackId,
            stalledSec: Math.round(stallInput.stalledMs / 1000),
            ladderAt: stallLastActionRef.current,
            // 게이트 입력값 원본 — 어느 게이트가 걸렸는지 교차 확인용.
            playing: stallInput.playing,
            suppressed: stallInput.suppressed,
            autoplayBlocked: stallInput.autoplayBlocked,
            subscriptionBlocked: stallInput.subscriptionBlocked,
            crossfading: stallInput.crossfading,
            fruitlessSkips: stallInput.fruitlessSkips,
            hardResetDone: stallInput.hardResetDone,
            // 엘리먼트 실제 상태 — paused=false 인데 위치가 안 움직이는 경우를 가른다.
            paused: el.paused,
            ended: el.ended,
            readyState: el.readyState,
            networkState: el.networkState,
            currentTime: Math.round(el.currentTime * 1000) / 1000,
            audioGeneration: audioGenerationRef.current,
            online: typeof navigator === 'undefined' ? null : navigator.onLine,
            visibility: typeof document === 'undefined' ? null : document.visibilityState,
            path: typeof location === 'undefined' ? null : location.pathname,
          },
        });
      }

      // DESYNC-RESYNC — store 의 재생 의도와 엘리먼트 실제 상태가 모순이고 소리도
      // 멈춘 경우, **의도를 실제 상태에 맞춘다.** 여기서 play() 를 부르지 않는다.
      //
      // 왜 필요한가 — 화정점 2026-10-05. store.playing === false 하나로
      //   · resolveStallAction 이 'none' → 복구 사다리가 영구 정지
      //   · continue_listening 저장 effect 가 early-return → 감시선도 끊김
      //   · useAudioRecoveryManager.shouldAttemptPlay() 가 play 를 거부하고
      //     재생 중인 엘리먼트를 force-pause
      // 세 개가 동시에 죽어 스스로 유지되는 상태가 된다. 그날 audio_frozen 은
      // paused:false · readyState:4 로 찍혔는데 playback_stalled 는 0건이었다.
      //
      // 원인은 미확정이다. 이 블록은 원인을 고치지 않고, 그 죽은 상태가 오래
      // 지속되지 않게만 한다. 판정은 isPlaybackStateDesync 가 전담하고
      // suppressed · autoplayBlocked · subscriptionBlocked · crossfading · ended ·
      // paused · readyState 를 모두 거른다 — 정상 정지는 엘리먼트도 paused 이므로
      // 사용자 의도와 본사 스케줄은 구조적으로 침범되지 않는다.
      if (
        action === 'none'
        && now - lastDesyncResyncAtRef.current >= FROZEN_REPORT_MIN_INTERVAL_MS
        && isPlaybackStateDesync({
          businessMode: true,
          playing: stallInput.playing,
          // 클로저의 `playable` 을 쓰지 않는다 — 이 effect 는 [businessMode] 로 한 번만
          // 만들어지므로 그 값이 고정(stale)된다. 워커 ticker 를 트랙마다 재생성하는 것은
          // 더 위험하므로, 이 파일이 이미 쓰는 방식(1132행)대로 store 에서 live 로 읽는다.
          // 컴포넌트의 `playable` 정의(405행)와 동일한 식이다.
          playable: isPlayableUrl(store.queue[store.index]?.audio_url),
          paused: el.paused,
          ended: el.ended,
          crossfading: stallInput.crossfading,
          suppressed: stallInput.suppressed,
          autoplayBlocked: stallInput.autoplayBlocked,
          subscriptionBlocked: stallInput.subscriptionBlocked,
          readyState: el.readyState,
          stalledMs: stallInput.stalledMs,
        })
      ) {
        lastDesyncResyncAtRef.current = now;
        const stalledSec = Math.round(stallInput.stalledMs / 1000);
        recordFlightEvent('STALL_SNAPSHOT', {
          el, audioElementId: getAudioObjectId(el),
          extra: { action: 'desync_resync', prevAction: stallLastActionRef.current, stalledMs: Math.round(stallInput.stalledMs) },
        });
        beaconPlaybackDiagnostic('playback_stalled', {
          reason: 'self_heal',
          playerMode: 'store',
          context: {
            kind: 'state_desync',
            build: pageBuildHash(),
            playerInstanceId: getPlayerInstanceId(),
            trackId,
            stalledSec,
            ladderAt: stallLastActionRef.current,
            // 재동기화 직전의 모순 증거.
            storePlaying: stallInput.playing,
            audioPaused: el.paused,
            readyState: el.readyState,
            networkState: el.networkState,
            currentTime: Math.round(el.currentTime * 1000) / 1000,
            audioGeneration: audioGenerationRef.current,
            visibility: typeof document === 'undefined' ? null : document.visibilityState,
            online: typeof navigator === 'undefined' ? null : navigator.onLine,
            path: typeof location === 'undefined' ? null : location.pathname,
          },
        });
        console.warn('[audio:desync] 재생 의도와 엘리먼트 상태가 모순 — 의도를 실제에 맞춘다', {
          stalledSec, trackId, paused: el.paused, readyState: el.readyState,
        });
        // 다음 tick 부터 기존 사다리가 평소대로 올라간다. 복구는 사다리가 한다.
        usePlayerStore.setState({ playing: true });
        return;
      }

      // 같은 칸을 반복 실행하거나 사다리를 되돌아가지 않는다.
      if (action === 'none' || !isEscalation(stallLastActionRef.current, action)) return;
      const prevAction = stallLastActionRef.current;
      stallLastActionRef.current = action;
      stallRecoveryLevelRef.current = action;

      // FLIGHT-RECORDER-2 — 정지 순간의 스냅샷. 여기가 "정상 → 정지" 전환 직후의
      // 첫 관측 지점이다. 1칸 진입에서만 링버퍼를 서버로 내보낸다(레이트 리밋 적용).
      recordFlightEvent('STALL_SNAPSHOT', {
        el, audioElementId: getAudioObjectId(el),
        extra: { action, prevAction, stalledMs: Math.round(now - prog.ts) },
      });
      if (action === 'nudge') {
        recordFlightEvent('RECOVERY_LEVEL_1_START', { el, audioElementId: getAudioObjectId(el) });
        flushFlightRecorderRef.current('recovery_level_1');
      } else if (action === 'reload') {
        recordFlightEvent('RECOVERY_LEVEL_2_START', { el, audioElementId: getAudioObjectId(el) });
      } else if (action === 'skip') {
        recordFlightEvent('RECOVERY_LEVEL_3_START', { el, audioElementId: getAudioObjectId(el) });
      } else if (action === 'hard_reset') {
        recordFlightEvent('RECOVERY_LEVEL_4_START', { el, audioElementId: getAudioObjectId(el) });
      } else if (action === 'reload_page') {
        recordFlightEvent('CONTROLLED_RELOAD_REQUEST', { el, audioElementId: getAudioObjectId(el) });
      } else if (action === 'offline_hold') {
        recordFlightEvent('OFFLINE_RELOAD_SUPPRESSED', {
          el, audioElementId: getAudioObjectId(el),
          extra: { stalledMs: Math.round(now - prog.ts), fruitlessSkips: fruitlessSkipsRef.current },
        });
      }

      // SELF-HEAL-2 — paused 로 굳은 정지는 지금껏 계측에 한 번도 안 잡혔다
      // (숙대점 조사 시점 playback_stalled 0건). 사다리 첫 칸에서 한 번만 남겨
      // 다음엔 추측하지 않는다. nudge 로 바로 풀리는 흔한 경우까지 보여야
      // "몇 번이나 이 상태에 빠지는지" 를 알 수 있다.
      if (el.paused && prevAction === 'none') {
        void logPlaybackDiagnostic('playback_stalled', {
          reason: 'self_heal',
          playerMode: 'store',
          context: {
            kind: 'paused_stall', action,
            stalledSec: Math.round((now - prog.ts) / 1000),
            trackId, readyState: el.readyState,
            online: typeof navigator !== 'undefined' ? navigator.onLine : null,
          },
        });
      }

      const stalledSec = Math.round((now - prog.ts) / 1000);
      console.warn('[audio:selfheal] 매장 재생 정지 감지 — 자동 복구', {
        action, stalledSec, trackId, currentTime: ct,
        readyState: el.readyState, networkState: el.networkState,
        online: typeof navigator !== 'undefined' ? navigator.onLine : null,
      });

      if (action === 'offline_hold') {
        // 마지막 칸에 도달했지만 회선이 없다 — **페이지를 다시 띄우지 않는다.**
        // 같은 문서 안의 복구(nudge/reload/skip/hard_reset)는 이미 전부 시도했다.
        // 여기서는 기록만 남기고, 회선이 돌아오면 onOnline 이 사다리를 되감는다.
        void logPlaybackDiagnostic('playback_stalled', {
          reason: 'self_heal',
          playerMode: 'store',
          context: {
            kind: 'OFFLINE_RELOAD_SUPPRESSED',
            stalledSec, trackId,
            fruitlessSkips: fruitlessSkipsRef.current,
            online: typeof navigator !== 'undefined' ? navigator.onLine : null,
          },
        });
        console.warn('[audio:selfheal] 오프라인 — 페이지 재시작 보류', { stalledSec, trackId });
        return;
      }

      if (action === 'nudge') {
        // Recovery Manager 에 위임 — cooldown/escalation/로그가 이미 그 안에 있다.
        void recoverAudioRef.current?.('stalled', { source: 'stall-watchdog', stalledSec });
        return;
      }

      if (action === 'reload') {
        // 같은 위치로 소스를 다시 잡는다 (onError NETWORK 재시도와 같은 방식).
        const resumeAt = ct;
        try {
          recordFlightEvent('RECOVERY_LEVEL_2_LOAD', { el, audioElementId: getAudioObjectId(el) });
          el.load();
          const onceCanPlay = () => {
            el.removeEventListener('canplay', onceCanPlay);
            try {
              if (resumeAt > 0 && Number.isFinite(el.duration) && resumeAt < el.duration) {
                el.currentTime = resumeAt;
              }
            } catch { /* noop */ }
            const pr = observePlay(el.play(), 'recovery-l2-reload', el);
            if (pr && typeof pr.catch === 'function') pr.catch(() => { /* 다음 칸(skip)이 처리 */ });
          };
          el.addEventListener('canplay', onceCanPlay, { once: true });
        } catch { /* 다음 칸(skip)이 처리 */ }
        return;
      }

      if (action === 'hard_reset') {
        // 곡이 아니라 **엘리먼트**를 버린다. 큐·세션은 그대로 두므로 파급이 가장 작다.
        console.warn('[audio:selfheal] skip 무효 — 오디오 엘리먼트 재생성', {
          stalledSec, trackId, fruitlessSkips: fruitlessSkipsRef.current,
        });
        runHardResetRef.current();
        return;
      }

      if (action === 'reload_page' && reloadLosesAutoplay() && gestureRewindsRef.current < GESTURE_REWIND_LIMIT) {
        // 아이폰·아이패드 웹 — 페이지를 다시 띄우면 터치 전까지 무음이다(2026-11-27 이루밍 23시간).
        // 같은 문서 안의 복구(nudge → reload → skip → hard_reset)를 처음부터 다시 돌린다.
        // 그래도 안 살아나면 그때 재시작한다 — 그 뒤 터치 대기는 서버 알림(0570)이 잡는다.
        gestureRewindsRef.current += 1;
        stallProgressRef.current = { trackId, ct, ts: now };
        stallLastActionRef.current = 'none';
        stallRecoveryLevelRef.current = null;
        fruitlessSkipsRef.current = 0;
        hardResetDoneRef.current = false;
        hardResetAtRef.current = null;
        void logPlaybackDiagnostic('playback_stalled', {
          reason: 'self_heal',
          playerMode: 'store',
          context: { kind: 'GESTURE_RELOAD_SUPPRESSED', stalledSec, trackId, rewinds: gestureRewindsRef.current },
        });
        return;
      }

      if (action === 'reload_page') {
        // 마지막 칸 — skip 조차 듣지 않는 상태(숙대점 34분 정지가 이 경우였다).
        // 페이지를 다시 띄우면 오디오 엘리먼트·큐·워커가 전부 새로 만들어진다.
        // 부팅 루프 방지: 자가치유 리로드는 10분에 한 번까지만.
        const RELOAD_COOLDOWN_MS = 10 * 60 * 1000;
        let last = 0;
        try { last = Number(sessionStorage.getItem(SELF_HEAL_RELOAD_KEY) ?? '0'); } catch { /* noop */ }
        if (Date.now() - last < RELOAD_COOLDOWN_MS) {
          recordFlightEvent('CONTROLLED_RELOAD_SUPPRESSED_COOLDOWN', {
            el, audioElementId: getAudioObjectId(el),
            extra: { sinceLastMs: Date.now() - last, cooldownMs: RELOAD_COOLDOWN_MS },
          });
          // 쿨다운 중이면 사다리를 되돌려 skip 부터 다시 시도한다(가만히 있지 않는다).
          stallLastActionRef.current = 'reload';
          return;
        }
        try { sessionStorage.setItem(SELF_HEAL_RELOAD_KEY, String(Date.now())); } catch { /* noop */ }
        void logPlaybackDiagnostic('playback_stalled', {
          reason: 'self_heal',
          playerMode: 'store',
          context: { action: 'reload_page', stalledSec, trackId, online: navigator.onLine },
        });
        console.warn('[audio:selfheal] skip 실패 — 페이지 재시작', {
          stalledSec, trackId, fruitlessSkips: fruitlessSkipsRef.current,
        });
        reloadApp('self-heal stall reload');
        return;
      }

      // skip — 이 파일/이 위치가 문제다. cause 는 기본값(manual_next):
      // 자연 종료가 아니므로 플레이리스트 Cycle 완료 Signal 을 내면 안 된다.
      usePlaybackHealthStore.getState().reportPlaybackError('STALL_SKIP');
      // 한 마디도 못 들었으면 "곡이 문제" 가 아닐 수 있다 — 세어 둔다.
      if (ct < 1) fruitlessSkipsRef.current += 1;
      else fruitlessSkipsRef.current = 0;
      void logPlaybackDiagnostic('track_cut_short', {
        reason: 'skip',
        playerMode: 'store',
        context: {
          action: 'stall_skip', stalledSec, trackId,
          playedSeconds: Math.round(ct), fruitlessSkips: fruitlessSkipsRef.current,
        },
      });
      // 받아둔 곡으로 넘어갈 수 있으면 그쪽 — 다음 곡도 네트워크라면 같은 이유로 막힐 수 있다.
      // 준비를 기다리는 사이 곡이 이미 바뀌었으면 next() 하지 않는다(두 칸 넘어가지 않게).
      const skipFromId = store.queue[store.index]?.id ?? null;
      void jumpToCachedTrack('stall_skip').then((jumped) => {
        if (jumped) return;
        const st = usePlayerStore.getState();
        if ((st.queue[st.index]?.id ?? null) === skipFromId) st.next();
      });
    };

    // 화면이 꺼지면 메인 스레드 타이머는 스로틀링된다 — 정작 복구가 필요한 그 상황에서
    // 워치독이 잠든다(숙대점 34분 정지). Web Worker 타이머는 그 영향을 훨씬 덜 받는다.
    const ticker = startBackgroundTicker(tick, 3_000);
    if (import.meta.env.DEV) console.debug('[audio:selfheal] 워치독 시작', { ticker: ticker.kind });

    /**
     * 회선 복귀 — 사다리를 되감는다. **재연결 자체는 리로드 사유가 아니다.**
     *
     * 오프라인 동안 offline_hold 로 멈춰 있었다면 그 기록을 지우고 정지 시계를
     * 지금으로 옮긴다. 그래야 회선이 돌아온 직후에 마지막 칸이 곧바로 터지지 않고,
     * 사다리가 평소 간격(8초 → 20초 → …)으로 처음부터 다시 오른다.
     */
    const onNetworkBack = () => {
      // tick 과 같은 방식으로 활성 엘리먼트를 읽는다(effect deps 를 늘리지 않기 위해).
      const st = healthStateRef.current;
      const el = st.activeIdx === 0 ? audioARef.current : audioBRef.current;
      const ct = el ? el.currentTime : 0;
      // 회선이 끊긴 사이에도 캐시된 곡으로 소리가 나고 있었는가.
      const progressed = isMeaningfulProgress(stallProgressRef.current.ct, ct);
      const plan = decideReconnectReset(progressed);

      recordFlightEvent('NETWORK_RECONNECT_RESET', {
        el, audioElementId: el ? getAudioObjectId(el) : null,
        extra: {
          progressed,
          heldAt: stallLastActionRef.current,
          clearedFruitless: plan.clearFruitlessSkips,
        },
      });

      stallProgressRef.current = {
        trackId: stallProgressRef.current.trackId,
        ct,
        ts: performance.now(),           // resetStallClock
      };
      stallLastActionRef.current = 'none';   // clearLadder
      stallRecoveryLevelRef.current = null;
      if (plan.clearFruitlessSkips) fruitlessSkipsRef.current = 0;
      if (plan.clearHardResetDone) { hardResetDoneRef.current = false; hardResetAtRef.current = null; }
    };
    window.addEventListener('online', onNetworkBack);

    return () => {
      ticker.stop();
      window.removeEventListener('online', onNetworkBack);
    };
  }, [businessMode]);

  /* ============================================
   * Crossfade 엔진
   * ============================================ */
  const crossfadeRafRef = useRef<number | null>(null);
  const crossfadeTimeoutRef = useRef<number | null>(null);
  const triggeredAtTrackIdRef = useRef<string | null>(null);
  // X6.88 — 진행 중인 crossfade 의 force-complete 핸들 (idempotent).
  // visibility/heartbeat/onEnded 가 stuck crossfade 를 감지하면 이걸 호출.
  const forceCompleteCrossfadeRef = useRef<((reason: string) => void) | null>(null);

  function cancelCrossfade() {
    // Phase 3-1 — cancel 로그 (rAF/timeout 실제로 있었는지, force ref 있었는지 함께 기록)
    const hadRaf = crossfadeRafRef.current !== null;
    const hadTimeout = crossfadeTimeoutRef.current !== null;
    const hadForce = forceCompleteCrossfadeRef.current !== null;
    if (crossfadeRafRef.current !== null) {
      cancelAnimationFrame(crossfadeRafRef.current);
      crossfadeRafRef.current = null;
    }
    if (crossfadeTimeoutRef.current !== null) {
      window.clearTimeout(crossfadeTimeoutRef.current);
      crossfadeTimeoutRef.current = null;
    }
    forceCompleteCrossfadeRef.current = null;  // X6.88
    setCrossfading(false);
    triggeredAtTrackIdRef.current = null;
    // Phase 3-2 — health monitor crossfade-stuck timestamp clear
    crossfadeStartedAtRef.current = 0;
    if (hadRaf || hadTimeout || hadForce) {
      audioDebugWarn('[audio:engine:crossfade-abort]', { hadRaf, hadTimeout, hadForce });
      checkAudioHealth('crossfade-abort');
    }
  }

  /** 트랙 종료 X초 전 도달 시 crossfade 시작 */
  const startCrossfade = useCallback(async () => {
    // X6.88.1 — 매장 모드 hard runtime guard. localStorage 상태/사용자 override 무관
    // 매장에서는 어떤 경우에도 crossfade 가 동작하지 않음 (rAF stall 회귀 절대 차단).
    if (businessMode) return;
    // 가드 — 모든 조건 충족할 때만 진행
    if (!crossfadeEnabled || crossfadeSeconds <= 0) return;
    if (!playing) return;
    if (crossfading) return;
    if (repeat === 'one') return;
    if (!current || !current.audio_url) return;
    if (!Number.isFinite(duration) || duration <= 0) return;
    if (duration <= crossfadeSeconds + 5) return; // 곡이 너무 짧으면 X
    if (currentTime <= 10) return; // 시작 10초 안에는 절대 금지 (초기 튐 방지)
    if (currentTime < duration - crossfadeSeconds) return; // 아직 fade 시점 아님
    if (triggeredAtTrackIdRef.current === current.id) return;

    const nextIdx = computeNextIndex(queue.length, index, shuffle, shuffleOrder, repeat);
    if (nextIdx === null) return;
    const nextTrack = queue[nextIdx];
    if (!nextTrack || !nextTrack.audio_url || !isPlayableUrl(nextTrack.audio_url)) return;

    if (import.meta.env.DEV) {
      console.debug('[Player] crossfade start', {
        id: current.id,
        duration,
        currentTime,
        crossfadeSeconds,
        nextId: nextTrack.id,
      });
    }

    const nextAudio = nextRef();
    const activeAudio = activeRef();
    if (!nextAudio || !activeAudio) return;

    triggeredAtTrackIdRef.current = current.id;
    // Phase 3-2 — crossfade start timestamp (health monitor crossfade-stuck 감지 기준)
    crossfadeStartedAtRef.current = performance.now();

    // Phase 5-2 — src 재설정 idempotent guard.
    // preload effect 가 이미 nextAudio.src 를 세팅했으면 재설정 skip → 브라우저 재fetch 방지.
    const nextUrl = playbackSrcFor(nextTrack.audio_url);
    const alreadyLoaded = nextAudio.src === nextUrl || nextAudio.currentSrc === nextUrl;
    // Phase 3-1 — crossfade 실제 시작 로그 (guard 통과 후)
    audioDebugWarn('[audio:engine:crossfade-start]', {
      fromTrackId: current.id,
      toTrackId: nextTrack.id,
      activeIdx,
      swapToIdx: activeIdx === 0 ? 1 : 0,
      crossfadeSeconds,
      currentTime,
      duration,
      preloadedSrcMatch: alreadyLoaded,
      readyStateBefore: nextAudio.readyState,
      networkStateBefore: nextAudio.networkState,
    });

    if (!alreadyLoaded) {
      nextAudio.src = nextUrl;
    }
    // 기존 setup 유지 — currentTime=0/volume=0 은 fresh src 상태에서 idempotent.
    nextAudio.currentTime = 0;
    nextAudio.volume = 0;

    // Phase 5-2 — readyState<HAVE_FUTURE_DATA 이면 canplay 최대 READINESS_TIMEOUT_MS 대기.
    // 이미 준비되어 있으면 즉시 resolve (waitedMs=0). 초과 시 fallback 하고 그대로 진행.
    const readiness = await awaitAudioReadiness(nextAudio, PHASE_5_2_READINESS_TIMEOUT_MS);
    if (readiness.waitedMs > PHASE_5_2_DECODE_SLOW_MS) {
      audioDebugWarn('[audio:decode:slow]', {
        toTrackId: nextTrack.id,
        waitedMs: Math.round(readiness.waitedMs),
        ready: readiness.ready,
        readyState: readiness.readyState,
      });
    }
    if (!readiness.ready && nextAudio.networkState === 2 /* NETWORK_LOADING */) {
      audioDebugWarn('[audio:network:waiting]', {
        toTrackId: nextTrack.id,
        waitedMs: Math.round(readiness.waitedMs),
        networkState: nextAudio.networkState,
        readyState: nextAudio.readyState,
      });
    }

    // Phase 5-2 — 대기 도중 사용자가 skip 하면 current.id 가 바뀐다. 그 경우 이 crossfade 는
    // 이미 무효 (진짜 다음 곡이 다른 트랙일 수 있음). 안전하게 abort.
    const stAfterWait = usePlayerStore.getState();
    if (stAfterWait.queue[stAfterWait.index]?.id !== current.id) {
      recordFlightEvent('CROSSFADE_ABORT', { extra: { why: 'superseded', toTrackId: nextTrack.id } });
      audioDebugWarn('[audio:crossfade:superseded]', {
        expectedFromId: current.id,
        actualCurrentId: stAfterWait.queue[stAfterWait.index]?.id ?? null,
        toTrackId: nextTrack.id,
      });
      triggeredAtTrackIdRef.current = null;
      crossfadeStartedAtRef.current = 0;
      return;
    }

    recordFlightEvent('CROSSFADE_NEXT_PLAY_REQUEST', {
      el: nextAudio, audioElementId: getAudioObjectId(nextAudio),
      extra: { fromTrackId: current.id, toTrackId: nextTrack.id },
    });
    const p = observePlay(nextAudio.play(), 'crossfade-next', nextAudio, getAudioObjectId(nextAudio));
    if (p && typeof p.catch === 'function') {
      p.catch(() => {
        // 자동재생 실패 — 그냥 ended 핸들러가 다음 곡 처리
        triggeredAtTrackIdRef.current = null;
      });
    }

    recordFlightEvent('CROSSFADE_START', {
      extra: {
        fromAudioElementId: getAudioObjectId(activeRef()),
        toAudioElementId: getAudioObjectId(nextAudio),
        fromTrackId: current.id, toTrackId: nextTrack.id,
      },
    });
    setCrossfading(true);
    const targetVol = volume;
    const durationMs = crossfadeSeconds * 1000;
    const startedAt = performance.now();
    const swapToIdx: 0 | 1 = activeIdx === 0 ? 1 : 0;

    // X6.88 — completeSwap: idempotent. rAF tick / setTimeout safety / 외부 force 가 모두 호출.
    // 첫 호출만 실행, 이후는 no-op. crossfade rAF stall (hidden tab) 에서도 swap 보장.
    let completed = false;
    const completeSwap = (reason: string) => {
      if (completed) return;
      completed = true;
      console.info('[player] crossfade complete', {
        reason, from: current.id, to: nextTrack.id, elapsedMs: Math.round(performance.now() - startedAt),
      });
      // Phase 3-1 — engine-scope crossfade complete 로그 (reason 별 종료 경로 추적)
      audioDebugWarn('[audio:engine:crossfade-complete]', {
        reason,
        fromTrackId: current.id,
        toTrackId: nextTrack.id,
        elapsedMs: Math.round(performance.now() - startedAt),
        swapToIdx,
      });
      recordFlightEvent('CROSSFADE_SWAP', {
        extra: {
          why: reason, swapToIdx,
          fromTrackId: current.id, toTrackId: nextTrack.id,
        },
      });
      // 양쪽 audio 안전 처리 — 어떤 reason 이든 active 즉시 pause
      if (activeAudio) {
        recordPauseRequest('CROSSFADE', activeAudio, getAudioObjectId(activeAudio));
        activeAudio.pause();
        activeAudio.currentTime = 0;
        activeAudio.volume = 0;
      }
      // X6.61 — jumpTo 이전에 lastTrackIdRef 설정 → track sync useEffect 가 nextAudio.src 재설정 안 함
      lastTrackIdRef.current = nextTrack.id;
      // X6.79 — stale targetVol 보정: 현재 store volume 으로 nextAudio 볼륨 설정
      const storeVol = usePlayerStore.getState().volume;
      if (nextAudio) {
        nextAudio.volume = storeVol;
        if (nextAudio.muted) nextAudio.muted = false;
      }
      setActiveIdx(swapToIdx);
      recordFlightEvent('CROSSFADE_COMPLETE', { extra: { why: reason, toTrackId: nextTrack.id } });
      setCrossfading(false);
      if (crossfadeRafRef.current !== null) {
        cancelAnimationFrame(crossfadeRafRef.current);
        crossfadeRafRef.current = null;
      }
      if (crossfadeTimeoutRef.current !== null) {
        window.clearTimeout(crossfadeTimeoutRef.current);
        crossfadeTimeoutRef.current = null;
      }
      forceCompleteCrossfadeRef.current = null;
      // Phase 3-2 — health monitor crossfade-stuck 감지용 timestamp clear
      crossfadeStartedAtRef.current = 0;
      // playerStore 의 index 도 다음으로 (jumpTo 가 src 재설정하면 안 되니 단순 set)
      jumpTo(nextIdx);
      // Phase 3-2 — swap 직후 health check (invariant 확인)
      checkAudioHealth('crossfade-complete');
    };

    // 외부 (visibility / heartbeat / onEnded) 에서 호출 가능하게 expose
    forceCompleteCrossfadeRef.current = completeSwap;

    const tick = () => {
      if (completed) return;  // X6.88 — setTimeout/forceComplete 가 먼저 끝낸 경우 guard
      const now = performance.now();
      const t = Math.min(1, (now - startedAt) / durationMs);
      if (activeAudio) activeAudio.volume = Math.max(0, targetVol * (1 - t));
      if (nextAudio) nextAudio.volume = Math.min(1, targetVol * t);
      if (t < 1) {
        crossfadeRafRef.current = requestAnimationFrame(tick);
      } else {
        completeSwap('raf');
      }
    };
    crossfadeRafRef.current = requestAnimationFrame(tick);

    // X6.88 — Safety net: rAF stall (탭 hidden / page throttle) 시에도 swap 보장.
    // setTimeout 은 background 에서도 fire (≥1초 throttle 가능, 정지 X).
    // 정상 케이스에서는 tick 이 먼저 completeSwap 호출 → 이 setTimeout 은 no-op.
    crossfadeTimeoutRef.current = window.setTimeout(
      () => completeSwap('safety_timeout'),
      durationMs + 1000,
    );
    // activeRef / nextRef 는 ref 객체 (안정) — deps 포함 시 끝없는 재등록
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    businessMode,
    crossfadeEnabled,
    crossfadeSeconds,
    crossfading,
    playing,
    current,
    duration,
    currentTime,
    repeat,
    queue,
    index,
    shuffle,
    shuffleOrder,
    volume,
    activeIdx,
    jumpTo,
  ]);

  // duration - crossfadeSeconds 도달 감지 (강화된 가드)
  useEffect(() => {
    // X6.88.1 — 매장 모드 hard guard (localStorage 와 무관)
    if (businessMode) return;
    if (!crossfadeEnabled || crossfadeSeconds <= 0) return;
    if (!playing) return;
    if (crossfading) return;
    if (repeat === 'one') return;
    if (!Number.isFinite(duration) || duration <= 0) return;
    if (duration <= crossfadeSeconds + 5) return; // 곡이 너무 짧으면 X (3초 튐 방지)
    if (currentTime <= 10) return; // 시작 10초 안에는 절대 금지
    const remaining = duration - currentTime;
    if (remaining <= crossfadeSeconds && remaining > 0.2) {
      // startCrossfade 는 async. 실패는 내부에서 처리, 여기서는 fire-and-forget.
      void startCrossfade();
    }
  }, [businessMode, currentTime, duration, crossfadeEnabled, crossfadeSeconds, crossfading, playing, repeat, startCrossfade]);

  /* ============================================
   * Phase 5-2 — Next Track Preload
   * ----------------------------------------------
   * 목적: crossfade 시점보다 lead time 만큼 이전에 nextAudio.src 를 세팅해
   *   fetch/decode 을 미리 시작. crossfade 시작 latency 를 최소화.
   *
   * 규칙:
   *   • businessMode / crossfade 비활성 / repeat=one / no next → skip.
   *   • current.id 당 1회만 실행 (preloadedNextIdRef idempotent guard).
   *   • nextAudio.src 이미 같은 URL 이면 재설정 X (currentSrc/src 매칭).
   *   • audio.load() 신규 호출 X · currentTime 초기화 X · play() X.
   *   • canplay/error 리스너 { once: true } + 단일 setTimeout — polling 없음.
   *   • 모든 로그는 audioDebugWarn (debug flag OFF 시 조용).
   *   • 실패해도 startCrossfade 는 기존 경로로 fallback.
   * ============================================ */
  const preloadNextTrack = useCallback(() => {
    if (businessMode) return;
    if (!crossfadeEnabled || crossfadeSeconds <= 0) return;
    if (!playing) return;
    if (crossfading) return;
    if (repeat === 'one') return;
    if (!current) return;
    const nextIdx = computeNextIndex(queue.length, index, shuffle, shuffleOrder, repeat);
    if (nextIdx === null) return;
    const nextTrack = queue[nextIdx];
    if (!nextTrack || !nextTrack.audio_url || !isPlayableUrl(nextTrack.audio_url)) return;
    if (preloadedNextIdRef.current === nextTrack.id) return; // idempotent
    const nextAudio = nextRef();
    if (!nextAudio) return;

    // 이미 같은 src 로 로드되어 있으면 재설정 skip (browser 재fetch 방지).
    const nextUrl = playbackSrcFor(nextTrack.audio_url);
    const alreadyLoaded = nextAudio.src === nextUrl || nextAudio.currentSrc === nextUrl;
    if (alreadyLoaded) {
      preloadedNextIdRef.current = nextTrack.id;
      audioDebugWarn('[audio:preload:skip]', {
        fromTrackId: current.id,
        toTrackId: nextTrack.id,
        reason: 'already-loaded',
        readyState: nextAudio.readyState,
      });
      return;
    }

    preloadedNextIdRef.current = nextTrack.id;
    const startedAt = performance.now();

    audioDebugWarn('[audio:preload:start]', {
      fromTrackId: current.id,
      toTrackId: nextTrack.id,
      readyStateBefore: nextAudio.readyState,
      networkStateBefore: nextAudio.networkState,
      leadMs: PHASE_5_2_PRELOAD_LEAD_MS,
    });

    // src 재설정만 — load() / currentTime / play 모두 호출 안 함.
    // preload="metadata" 속성이 걸려 있으므로 브라우저가 자동으로 metadata fetch.
    nextAudio.src = nextUrl;

    // 이전 preload timer 정리 (다른 track 으로 preload 재시작한 경우)
    if (preloadTimeoutRef.current !== null) {
      window.clearTimeout(preloadTimeoutRef.current);
      preloadTimeoutRef.current = null;
    }

    let done = false;
    const cleanup = () => {
      nextAudio.removeEventListener('canplay', onReady);
      nextAudio.removeEventListener('error', onErrorEv);
      if (preloadTimeoutRef.current !== null) {
        window.clearTimeout(preloadTimeoutRef.current);
        preloadTimeoutRef.current = null;
      }
    };
    const onReady = () => {
      if (done) return;
      done = true;
      cleanup();
      audioDebugWarn('[audio:preload:ready]', {
        toTrackId: nextTrack.id,
        waitedMs: Math.round(performance.now() - startedAt),
        readyState: nextAudio.readyState,
        networkState: nextAudio.networkState,
      });
    };
    const onErrorEv = () => {
      if (done) return;
      done = true;
      cleanup();
      audioDebugWarn('[audio:preload:error]', {
        toTrackId: nextTrack.id,
        elapsedMs: Math.round(performance.now() - startedAt),
        errCode: nextAudio.error?.code ?? null,
      });
      // preload 실패 시 idempotent guard 해제 → 다음 preload trigger 에서 재시도 가능.
      // startCrossfade 는 나중에 자체 readiness 대기로 fallback.
      preloadedNextIdRef.current = null;
    };
    nextAudio.addEventListener('canplay', onReady, { once: true });
    nextAudio.addEventListener('error', onErrorEv, { once: true });
    preloadTimeoutRef.current = window.setTimeout(() => {
      if (done) return;
      done = true;
      cleanup();
      audioDebugWarn('[audio:preload:timeout]', {
        toTrackId: nextTrack.id,
        elapsedMs: PHASE_5_2_PRELOAD_LEAD_MS,
        readyState: nextAudio.readyState,
        networkState: nextAudio.networkState,
      });
      // timeout 은 poison 아님 — src 는 이미 세팅, 브라우저는 계속 로드 중.
      // startCrossfade 의 awaitAudioReadiness 가 최종 800ms 대기 후 fallback 처리.
    }, PHASE_5_2_PRELOAD_LEAD_MS);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [businessMode, crossfadeEnabled, crossfadeSeconds, playing, crossfading, repeat, current, queue, index, shuffle, shuffleOrder]);

  // Preload trigger — remaining ∈ [crossfadeSeconds+1, crossfadeSeconds+PRELOAD_LEAD_MS/1000] 창에서 실행.
  useEffect(() => {
    if (businessMode) return;
    if (!crossfadeEnabled || crossfadeSeconds <= 0) return;
    if (!playing) return;
    if (crossfading) return;
    if (repeat === 'one') return;
    if (!Number.isFinite(duration) || duration <= 0) return;
    if (duration <= crossfadeSeconds + 5) return;
    if (currentTime <= 10) return;
    const remaining = duration - currentTime;
    const preloadWindowEnd = crossfadeSeconds + PHASE_5_2_PRELOAD_LEAD_MS / 1000;
    const preloadWindowStart = crossfadeSeconds + 1; // crossfade 진입 직전 1초 buffer
    if (remaining <= preloadWindowEnd && remaining > preloadWindowStart) {
      preloadNextTrack();
    }
  }, [businessMode, crossfadeEnabled, crossfadeSeconds, playing, crossfading, repeat, currentTime, duration, preloadNextTrack]);

  // 트랙 변경 시 idempotent guard 리셋 · 진행 중 preload timer 정리.
  useEffect(() => {
    preloadedNextIdRef.current = null;
    if (preloadTimeoutRef.current !== null) {
      window.clearTimeout(preloadTimeoutRef.current);
      preloadTimeoutRef.current = null;
    }
  }, [current?.id]);

  // 언마운트 시 preload timer 정리.
  useEffect(() => {
    return () => {
      if (preloadTimeoutRef.current !== null) {
        window.clearTimeout(preloadTimeoutRef.current);
        preloadTimeoutRef.current = null;
      }
    };
  }, []);

  // 사용자 next/prev 시 fade 취소 (unmount 시 정리)
  // cancelCrossfade 는 매 렌더 재생성되지만 unmount 시점에 stale ref 를 참조해도
  // 실제 취소해야 할 rAF/timeout 은 이미 unmount 로 무의미해지므로 무해.
  useEffect(() => {
    return () => cancelCrossfade();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Phase 3-1 — audio element 진단 이벤트 listener.
  // stalled / waiting / suspend / emptied / playing / pause 는 React 이벤트 props 로
  // 노출 안 되거나 부수효과 있어 native addEventListener 로 감지 로그만 남긴다.
  // audio ref 가 remount 되면 audioMountRevision 이 오르므로 재부착.
  useEffect(() => {
    const a = audioARef.current;
    const b = audioBRef.current;
    const events = ['stalled', 'waiting', 'suspend', 'emptied', 'playing', 'pause'] as const;
    type Handler = { el: HTMLAudioElement; ev: string; fn: (e: Event) => void };
    const handlers: Handler[] = [];
    const attach = (el: HTMLAudioElement | null, slot: 'A' | 'B') => {
      if (!el) return;
      events.forEach((ev) => {
        const fn = () => {
          audioDebugWarn('[audio:engine:event]', {
            slot,
            event: ev,
            paused: el.paused,
            ended: el.ended,
            readyState: el.readyState,
            networkState: el.networkState,
            currentTime: el.currentTime,
            crossfadeInProgress: crossfading,
          });
          // BRAND-PLAYER-UNATTENDED-RECOVERY-1 — 실제로 소리가 나기 시작하면
          // 이 트랙의 네트워크 재시도 예산과 연속 자동스킵 streak 을 되돌린다.
          // (기존에는 수동 ▶ 클릭에서만 초기화돼, 24시간 매장에서 한 곡이 며칠에 걸쳐
          //  순간 끊김 3회를 누적하면 그 뒤로는 첫 blip 에 바로 영구 정지했다.)
          // 실제 소리 여부를 전역에 반영 — 배포 리로드 게이트가 이 값을 본다.
          // 활성 슬롯 판정은 healthStateRef 로 한다. activeRef() 는 렌더 스코프
          // activeIdx 를 닫아버려 deps 가 [] 인 이 effect 안에서는 stale 이 된다.
          const activeIdxNow = healthStateRef.current.activeIdx;
          const isActiveEl = (slot === 'A' && activeIdxNow === 0) || (slot === 'B' && activeIdxNow === 1);
          // 소리가 나기 시작한 것은 어느 슬롯이든 사실이다(크로스페이드 중엔 둘 다 난다).
          if (ev === 'playing') perfMark('playing');
          if (ev === 'playing') usePlaybackHealthStore.getState().setAudioActive(!el.paused);
          // 반대로 **꺼졌다** 는 판정은 활성 슬롯에서만 받는다. 비활성(프리로드)
          // 슬롯을 정리할 때 나는 pause/emptied 까지 받으면, 활성이 멀쩡히 재생
          // 중인데 audioActive 가 false 로 떨어진다 — 그 값은 배포 리로드 게이트와
          // heartbeat 의 "실제 소리가 난 곡" 보고를 좌우한다.
          if ((ev === 'pause' || ev === 'emptied') && isActiveEl) {
            usePlaybackHealthStore.getState().setAudioActive(false);
          }
          if (ev === 'playing' && !el.paused) {
            const tid = usePlayerStore.getState().queue[usePlayerStore.getState().index]?.id;
            if (tid) networkRetriedRef.current.delete(tid);
            autoSkipStreakRef.current = 0;
            // 소리가 실제로 나기 시작 → 자동재생 차단 안내 해제
            if (usePlaybackHealthStore.getState().autoplayBlocked) {
              usePlaybackHealthStore.getState().setAutoplayBlocked(false);
            }
            // 차단 구간이 열려 있었다면 **정확히 1회** 복구를 기록한다.
            // 플래그가 아니라 실제 소리를 기준으로 삼는다 — 오버레이를 눌렀어도
            // 재생이 실패했으면 복구가 아니다.
            const recovered = noteAudiblePlayback();
            if (recovered) {
              recordFlightEvent('AUTOPLAY_RECOVERED', {
                el, audioElementId: getAudioObjectId(el),
                extra: { source: recovered.source, blockedForMs: recovered.blockedForMs },
              });
              void logPlaybackDiagnostic('autoplay_recovered', {
                playerMode: businessMode ? 'store' : 'personal',
                context: {
                  source: recovered.source,
                  blockedForMs: recovered.blockedForMs,
                  // 브라우저가 알려주는 만큼만 적는다. 없으면 null — 추측하지 않는다.
                  userActivation: typeof navigator !== 'undefined'
                    && 'userActivation' in navigator
                    ? Boolean((navigator as unknown as { userActivation?: { hasBeenActive?: boolean } })
                        .userActivation?.hasBeenActive)
                    : null,
                },
              });
            }
          }
          // Phase 3-2 — engine event 마다 health check
          checkAudioHealth(`event:${ev}`);
        };
        el.addEventListener(ev, fn);
        handlers.push({ el, ev, fn });
        // Phase 5-1 — attach counter
        listenerAttachCountRef.current += 1;
      });
    };
    attach(a, 'A');
    attach(b, 'B');
    return () => {
      handlers.forEach(({ el, ev, fn }) => {
        el.removeEventListener(ev, fn);
        // Phase 5-1 — detach counter
        listenerDetachCountRef.current += 1;
      });
      audioDebugWarn('[audio:engine:cleanup] event listeners removed', {
        count: handlers.length,
        audioMountRevision,
        totalAttach: listenerAttachCountRef.current,
        totalDetach: listenerDetachCountRef.current,
      });
    };
    // crossfading 은 log 안에서만 쓰이는 snapshot 이므로 deps 로 안 넣어도 됨.
    // audioMountRevision 은 A/B ref 실제 mount 시점 신호.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [audioMountRevision]);

  if (!current) return null;

  /* ---------- audio element handlers (active 만) ---------- */
  function onTimeUpdate(e: React.SyntheticEvent<HTMLAudioElement>) {
    const target = e.currentTarget;
    // X6.2.13 — activeRef 가드 완화. currentSrc / current.audio_url 매칭 기반.
    // 오프라인 캐시 적중 시 src 는 blob: object URL 이라 경로 비교가 불가능하다 → 공용 판정 사용.
    {
      const m = matchesTrack(current?.audio_url, target.currentSrc);
      if (m === 'mismatch') return; // 다른 트랙 audio 의 timeupdate 무시
      if (m === 'unknown' && target !== activeRef()) return;
    }
    const t = target.currentTime;
    // 실제로 진행했을 때만 찍는다.
    //
    // load() 는 currentTime 을 0 으로 되돌리면서 timeupdate 를 한 번 발화한다.
    // 그걸 "첫 소리" 로 치면 사건이 거기서 닫혀 버려서, 뒤에 오는 canplay/playing 이
    // 측정에서 통째로 빠진다(도달못함=canplay,playCall,playing 으로 보였다).
    if (t > 0) perfMark('firstProgress');

    // Phase 3-1 — stuck detection.
    // paused=false 인데 currentTime 이 2초 이상 진행 안 하면 recovery play 1회.
    // 1초 cooldown. play() 만 재호출, load()/src 재설정 X.
    const nowTs = performance.now();
    const nowTrackId = current?.id ?? null;
    const lastProgress = lastProgressRef.current;
    if (
      lastProgress.trackId === nowTrackId &&
      Math.abs(t - lastProgress.ct) < 0.01 &&
      !target.paused &&
      !target.ended &&
      nowTs - lastProgress.ts > 2000
    ) {
      if (nowTs - lastStuckRecoveryAtRef.current > 1000) {
        lastStuckRecoveryAtRef.current = nowTs;
        audioDebugWarn('[audio:engine:stuck]', {
          trackId: nowTrackId,
          currentTime: t,
          lastCT: lastProgress.ct,
          stallMs: Math.round(nowTs - lastProgress.ts),
          readyState: target.readyState,
          networkState: target.networkState,
          paused: target.paused,
        });
        const p = observePlay(target.play(), 'engine-stuck', target);
        if (p && typeof p.catch === 'function') {
          p.then(() => {
            audioDebugWarn('[audio:engine:recovery-play] ok', { trackId: nowTrackId });
          }).catch((e) => {
            const err = e as { name?: string; message?: string };
            audioDebugWarn('[audio:engine:recovery-play] failed', {
              trackId: nowTrackId,
              err: err.name ?? err.message ?? String(e),
            });
            try {
              toast.warning('재생이 멈춘 것 같아요. 다시 재생해 주세요.');
            } catch { /* silent */ }
          });
        }
      }
    }
    if (Math.abs(t - lastProgress.ct) >= 0.01 || lastProgress.trackId !== nowTrackId) {
      lastProgressRef.current = { trackId: nowTrackId, ct: t, ts: nowTs };
    }

    // 25 — 서버로 보내는 "마지막 진행 시각" 은 **의미 있는 진행**일 때만 갱신한다.
    //
    // 예전 조건은 `|Δct| >= 0.01 || 곡이 바뀜` 이었다. 2026-09-15 숙대점에서
    // 얼어붙은 곡을 36초마다 건너뛰었는데, **곡이 바뀌었다는 사실만으로** 이
    // 시각이 갱신되어 서버는 27분 무음을 끝까지 정상으로 봤다. 곡 전환은 진행이
    // 아니다 — 기준점만 옮긴다(mediaProgress.ts).
    const pv = advanceProgressAnchor(progressAnchorRef.current, nowTrackId, t);
    progressAnchorRef.current = pv.anchor;
    if (countsAsPlayback(pv)) {
      // currentTime 이 **실제로** 늘어난 순간. heartbeat 가 이 시각을 서버로 옮긴다.
      // 모듈 변수 한 줄 대입이라 리렌더가 없다 — timeupdate 는 초당 4회 온다.
      noteAudioProgress(Date.now(), { readyState: target.readyState, networkState: target.networkState });
    }

    setCurrentTime(t);
    accumulatePlaylistView(t);
    enforcePreviewLimit(t);
    // 스킵 판정용 진행도 스냅샷 (트랙 변경 시 직전 트랙의 played/duration 으로 사용)
    if (current) {
      const dur = target.duration;
      skipProgressRef.current = {
        id: current.id,
        played: t,
        duration: Number.isFinite(dur) ? dur : 0,
      };
    }
    // Phase 3-2 — health monitor hook (event-driven, cooldown-guarded)
    checkAudioHealth('timeupdate');
  }

  // 직전 트랙이 "스킵"인지 판정해 silent 하게 기록. (다음/다른곡선택/중도이탈 = 스킵)
  // 자연 종료(onEnded·crossfade), 이전 버튼, 재생 실패 트랙, 비-카탈로그 컨텍스트는 제외.
  function evaluateSkip(outgoingId: string) {
    const reason = skipReasonRef.current;
    const wasNaturalEnd =
      naturalEndRef.current === outgoingId || triggeredAtTrackIdRef.current === outgoingId;
    const wasPrev = prevPressedRef.current;
    // one-shot 신호 리셋
    naturalEndRef.current = null;
    prevPressedRef.current = false;
    skipReasonRef.current = 'manual_skip';

    if (wasNaturalEnd) return; // 끝까지 들음(자동 advance / crossfade)
    if (wasPrev) return; // 이전 버튼
    if (isTrackFailed(outgoingId)) return; // 재생 실패(에러)
    const ctx = playlistContext;
    if (!ctx || ctx.type !== 'catalog') return; // 카탈로그 플레이리스트에서만 집계

    const prog = skipProgressRef.current;
    if (!prog || prog.id !== outgoingId) return; // 진행도 스냅샷 없음 → 미재생 간주
    const dur = prog.duration > 0 ? prog.duration : null;
    void recordTrackSkip(ctx.id, outgoingId, prog.played, dur, reason);
    // AI 큐레이션 behavior 이벤트 (정산용 stream_events 와 분리) — skip
    void recordPlayEvent({ trackId: outgoingId, playlistId: ctx.id, eventType: 'skip', played: prog.played, duration: dur, skipReason: reason, anonId: getAnonymousId() });
    // X4.3 — playback_events_v2 skip (parallel layer)
    void logPlaybackEventV2({
      trackId: outgoingId, eventType: 'skip',
      sessionId: pev2SessionRef.current,
      listenedSeconds: prog.played,
      trackDurationSeconds: dur ?? undefined,
      completionPercent: dur && dur > 0 ? Math.min(100, (prog.played / dur) * 100) : undefined,
      volume, muted: volume === 0,
      playlistId: ctx.id,
      anonymousId: getAnonymousId(),
    });
    // 사업자 회원 30초 이내 수동 스킵 → 자동 제외 후보 집계 (비사업자는 서버에서 무시). 정산 무관.
    if (prog.played <= 30) void recordBusinessEarlySkip(ctx.id, outgoingId, prog.played, dur, reason);
  }

  // 0104 — 무료회원 25초 미리듣기 강제. 실제 청취 delta 누적 (seek 점프/뮤트/일시정지 제외).
  function enforcePreviewLimit(t: number) {
    if (membership !== 'free') return;
    // 매장 모드는 미리듣기 자체가 없다(전체화면 차단) — 누적/업셀 모달 skip
    if (businessMode) return;
    // 곡 변경은 effect 가 리셋 — 여기선 같은 곡 기준으로 누적
    if (pvTrackIdRef.current !== current?.id) {
      previewLastTRef.current = t;
      return;
    }
    if (previewBlockedRef.current) {
      previewLastTRef.current = t;
      if (playing) {
        pause();
        openGate('upsell');
      }
      return;
    }
    const delta = t - previewLastTRef.current;
    previewLastTRef.current = t;
    if (playing && delta > 0 && delta < 2 && volume > 0) {
      previewSecRef.current += delta;
      if (previewSecRef.current >= PREVIEW_LIMIT_SECONDS) {
        previewBlockedRef.current = true;
        pause();
        toast.info(previewBlockMessage());
        openGate('upsell');
      }
    }
  }

  // 0102 — 플레이리스트 청취 조회수 누적.
  // 컨텍스트(플리)가 바뀌면 리셋. muted/저볼륨/일시정지 시 누적 안 함.
  // 곡이 바뀌어도 같은 컨텍스트면 합산. 10분(600s) 누적 시 1회 RPC.
  function accumulatePlaylistView(t: number) {
    const ctx = playlistContext;
    const ctxKey = ctx ? `${ctx.type}:${ctx.id}` : null;
    if (ctxKey !== pvCtxKeyRef.current) {
      // 컨텍스트 변경 → 누적 리셋
      pvCtxKeyRef.current = ctxKey;
      pvSecondsRef.current = 0;
      pvRecordedRef.current = false;
      pvLastTimeRef.current = t;
      return;
    }
    if (!ctx || pvRecordedRef.current) {
      pvLastTimeRef.current = t;
      return;
    }
    const delta = t - pvLastTimeRef.current;
    pvLastTimeRef.current = t;
    // delta 가 0~2초 범위 + 실제 재생 중 + 볼륨 충분할 때만 (seek 점프/뮤트/저볼륨 제외)
    if (playing && delta > 0 && delta < 2 && volume >= 0.1) {
      pvSecondsRef.current += delta;
      if (pvSecondsRef.current >= 600) {
        pvRecordedRef.current = true; // 중복 호출 방지
        void recordPlaylistQualifiedView(ctx.type, ctx.id, pvSecondsRef.current);
      }
    }
  }

  function onLoadedMetadata(e: React.SyntheticEvent<HTMLAudioElement>) {
    perfMark('loadedmetadata');
    const target = e.currentTarget;
    const d = target.duration;
    // X6.2.13 — activeRef 가드 완화. metadata 가 어떤 audio 에서 fire 됐든,
    // 그 audio 의 currentSrc 가 현재 트랙의 audio_url 과 같은 path 면 처리.
    // (매장 모드 / crossfade 등 activeIdx 가 다른 audio 를 가리킬 때 progress 0:00 멈춤 해결)
    {
      const m = matchesTrack(current?.audio_url, target.currentSrc);
      // preload 된 next track 의 metadata — 현재 트랙 progress 와 무관, 무시
      if (m === 'mismatch') return;
      // 판정 불가 시 fallback — activeRef 검사로
      if (m === 'unknown' && target !== activeRef()) return;
    }
    if (import.meta.env.DEV) {
      console.debug('[Player] loadedmetadata', { id: current?.id, duration: d, readyState: target.readyState, currentSrc: target.currentSrc });
    }
    if (Number.isFinite(d) && d > 0) clearMetaTimer();
    if (Number.isFinite(d)) setDuration(d);
    if (
      pendingSeekSec != null &&
      pendingSeekSec > 1 &&
      Number.isFinite(d) &&
      pendingSeekSec < d - 0.5
    ) {
      try {
        target.currentTime = pendingSeekSec;
        setCurrentTime(pendingSeekSec);
      } catch {
        /* iOS Safari 가끔 거부 — 무시 */
      }
    }
    setPendingSeek(null);
  }

  /** X6.2.13 — durationchange 이벤트도 처리 (일부 환경에서 loadedmetadata 가 0 으로 fire 후 duration 만 늦게 갱신) */
  function onDurationChange(e: React.SyntheticEvent<HTMLAudioElement>) {
    const target = e.currentTarget;
    const d = target.duration;
    if (!Number.isFinite(d) || d <= 0) return;
    // current track 매칭
    {
      const m = matchesTrack(current?.audio_url, target.currentSrc);
      if (m === 'mismatch') return;
      if (m === 'unknown' && target !== activeRef()) return;
    }
    setDuration(d);
    clearMetaTimer();
    if (import.meta.env.DEV) {
      console.debug('[Player] durationchange', { id: current?.id, duration: d });
    }
  }

  function onCanPlay(e: React.SyntheticEvent<HTMLAudioElement>) {
    perfMark('canplay');
    if (e.currentTarget !== activeRef()) return;
    if (!playing) return;
    const audio = e.currentTarget;
    if (!audio.paused) return;
    if (import.meta.env.DEV) {
      console.debug('[Player] canplay → auto-play', { id: current?.id, readyState: audio.readyState, currentSrc: audio.currentSrc });
    }
    void attemptPlay(audio, 'canplay');
    checkAudioHealth('canplay');
  }

  // play() 호출 + 성공/실패 로그 + 일시적 실패 시 1회 재시도 (AbortError/NotAllowedError 제외)
  async function attemptPlay(audio: HTMLAudioElement, label: string) {
    perfMark('playCall');
    breadcrumb('play-attempt', {
      label, track: current?.id ?? '—', activeIdx,
      readyState: audio.readyState, paused: audio.paused,
    });
    // Phase 2-4 hotfix — 첫 play 이전에 audio.sinkId === desired 보장.
    //   • sinkReady=true 이면 즉시 skip (fast path, per-tag idempotent)
    //   • 실패해도 play 자체는 진행 (기본 출력 fallback)
    {
      const desiredSinkId = useAudioOutputStore.getState().sinkId;
      const activeAudio = activeRef() as (HTMLAudioElement & { sinkId?: string }) | null;
      const inactiveAudio = nextRef() as (HTMLAudioElement & { sinkId?: string }) | null;
      audioDebugWarn('[audio:sink:first-play-check]', {
        label,
        desiredSinkId,
        activeSinkId: activeAudio?.sinkId,
        inactiveSinkId: inactiveAudio?.sinkId,
        sinkReady,
        activeReadyState: activeAudio?.readyState,
        inactiveReadyState: inactiveAudio?.readyState,
      });
      // Phase 2-6 진단 로그 D — 실제 play 대상 audio 가 Guardian 이 sink 적용한 audio 와
      // 동일 객체인지 검증. activeRef/nextRef 매핑 오류, crossfade swap race, 다른 audio 에
      // play() 호출되는 경우 등을 판별.
      const audioObjectId = getAudioObjectId(audio);
      const activeAudioObjectId = activeAudio ? getAudioObjectId(activeAudio) : '<null>';
      const nextAudioObjectId = inactiveAudio ? getAudioObjectId(inactiveAudio) : '<null>';
      audioDebugWarn('[audio:sink:play-audit]', {
        label,
        desiredSinkId,
        sinkReady,
        activeRefSinkId: activeAudio?.sinkId,
        nextRefSinkId: inactiveAudio?.sinkId,
        playTargetSinkId: (audio as HTMLAudioElement & { sinkId?: string }).sinkId,
        playTargetMatchesActive: audio === activeAudio,
        playTargetMatchesNext: audio === inactiveAudio,
        playTargetSrc: audio.currentSrc,
        activeSrc: activeAudio?.currentSrc,
        nextSrc: inactiveAudio?.currentSrc,
        playTargetAudioObjectId: audioObjectId,
        activeAudioObjectId,
        nextAudioObjectId,
        activeIdx,
      });
      if (!sinkReady) {
        const ok = await ensureSinkReady(label);
        if (!ok) {
          audioDebugWarn(`[audio:sink:first-play-check] ensureSinkReady=false (${label}) — proceeding with default fallback`);
        }
      }
    }
    const expectedSrc = audio.currentSrc;
    try {
      await observePlay(audio.play(), 'play-target', audio, getAudioObjectId(audio));
      // muted=true 면 안전 해제 (브라우저/사용자 실수 방어)
      if (audio.muted) {
        if (import.meta.env.DEV) console.warn(`[Player] muted=true 감지 — 자동 해제 (${label})`);
        audio.muted = false;
      }
      // 설정값과 어긋나면 되돌린다(크로스페이드 중간 아님).
      // 0 만 보면, 끊긴 crossfade 가 남긴 0.2 같은 값은 그대로 지나가 소리만 작아진다.
      if (!crossfading && Math.abs(audio.volume - volume) > 0.01) {
        console.warn(`[player] 볼륨 어긋남 감지 — 사용자 볼륨(${volume})으로 복원 (${label})`, {
          actual: audio.volume,
        });
        audio.volume = volume;
      }
      if (import.meta.env.DEV) {
        console.debug(`[Player] play() ok (${label})`, {
          id: current?.id, currentSrc: audio.currentSrc, currentTime: audio.currentTime, duration: audio.duration,
          readyState: audio.readyState, paused: audio.paused, muted: audio.muted, volume: audio.volume, crossfading,
        });
        // 1s 후 currentTime 실제 진행 여부 검증 — paused 아님 + 같은 src 인 경우에만
        const verifyAt = performance.now();
        window.setTimeout(() => {
          if (audio.paused) return; // 사용자가 일시정지했으면 무시
          if (audio.currentSrc !== expectedSrc) return; // 그 사이 트랙 바뀌었으면 무시
          const elapsed = (performance.now() - verifyAt) / 1000;
          console.debug(`[Player] playback progress @1s (${label})`, {
            currentTime: audio.currentTime, elapsed_real: elapsed.toFixed(2), volume: audio.volume, muted: audio.muted,
          });
          if (audio.currentTime <= 0.05) {
            console.warn(`[Player] currentTime 정체 (${label}) — 1s 경과해도 currentTime=${audio.currentTime}. ` +
              '브라우저 오디오 출력 차단 의심 (시스템 mute / 사이트 권한 / 가속 코덱 이슈).');
          }
        }, 1000);
      }
    } catch (err: unknown) {
      const e = err as DOMException;
      // 실패 기록은 조건 없이 남긴다 — AbortError/NotAllowedError 는 사용자에게
      // 보일 실패가 아니지만, 왜 소리가 안 나는지 추적할 때는 그게 가장 중요한 단서다.
      logPlaybackDiag({
        stage: 'play-reject',
        trackId: current?.id ?? null,
        playlistId: playlist?.id ?? null,
        sourceType: playlistContext?.type ?? null,
        queueIndex: index,
        failedTrack: current ? isTrackFailed(current.id) : null,
        audio,
        error: e,
        extra: {
          label,
          benign: isBenignPlayRejection(e?.name),
          activeIdx,
          crossfading,
          storePlaying: playing,
        },
      });
      if (e?.name === 'AbortError') {
        if (import.meta.env.DEV) console.debug(`[Player] play() AbortError (${label}) — src 변경으로 인한 무효화`);
        return;
      }
      if (e?.name === 'NotAllowedError') {
        if (import.meta.env.DEV) console.warn(`[Player] play() NotAllowedError (${label}) — autoplay 차단됨`);
        // BRAND-PLAYER-UNATTENDED-RECOVERY-1 — 매장/브랜드 플레이어는 여기서 pause() 하면 끝난다.
        // 서비스워커 자동 업데이트로 페이지가 스스로 리로드되면 사용자 제스처가 없는 상태로
        // 재생이 시작되는데, 그때 autoplay 가 한 번 막히면 playing=false 가 되고 자동 복구가
        // 전부 죽어 무인 매장은 영구 무음이 된다. playing=true 를 유지해 Recovery Manager 가
        // 계속 재시도하게 두고(화면을 한 번 건드리는 순간 즉시 붙는다), 안내만 남긴다.
        if (businessMode) {
          setErrored(true);
          // 무인 매장에서는 토스트를 아무도 못 본다 — 전체화면 안내(PlaybackBlockedOverlay)를 띄운다.
          usePlaybackHealthStore.getState().setAutoplayBlocked(true);
          // 이 시점부터 "실제로 소리가 났는가" 를 지켜본다 — 풀린 순간을 1회 기록한다.
          noteAutoplayBlocked();
          // 직전 리로드 사유와 함께 남긴다 — 배포 때문인지 탭 정리 때문인지 구분하려면 이게 필요하다.
          flushFlightRecorderRef.current('play_rejected', 'NotAllowedError');
          void logPlaybackDiagnostic('autoplay_blocked', {
            reason: lastReloadReasonRef.current,
            playerMode: 'store',
            context: { trackId: current?.id ?? null, online: navigator.onLine },
          });
          return;
        }
        pause();
        toast.info('재생 버튼을 한 번 눌러주세요. (모바일은 자동재생이 제한돼요)');
        return;
      }
      if (import.meta.env.DEV) console.warn(`[Player] play() rejected (${label}) — 250ms 후 재시도 1회`, { name: e?.name, message: e?.message });
      // 재시도 1회 — src 가 같고 여전히 paused 일 때만
      await new Promise((r) => window.setTimeout(r, 250));
      if (audio.currentSrc !== expectedSrc) {
        if (import.meta.env.DEV) console.debug(`[Player] play() retry 취소 (${label}) — src 가 그 사이 변경됨`);
        return;
      }
      if (!audio.paused) return;
      try {
        await observePlay(audio.play(), 'play-target-retry', audio);
        if (import.meta.env.DEV) console.debug(`[Player] play() ok (${label} retry)`, { id: current?.id, currentSrc: audio.currentSrc });
      } catch (err2: unknown) {
        const e2 = err2 as DOMException;
        if (e2?.name === 'AbortError' || e2?.name === 'NotAllowedError') return;
        if (import.meta.env.DEV) console.error(`[Player] play() retry 실패 (${label})`, { name: e2?.name, message: e2?.message });
        // 매장 모드는 의도를 유지한다 — 복구 사다리가 이어서 처리한다.
        if (!shouldStopOnLoadFailure({ businessMode })) return;
        pause();
        toast.error('재생 시작에 실패했어요. 다시 시도해주세요.');
      }
    }
  }

  function onSeek(e: React.ChangeEvent<HTMLInputElement>) {
    const v = Number(e.target.value);
    const audio = activeRef();
    if (audio && Number.isFinite(audio.duration)) {
      audio.currentTime = v;
    }
    setCurrentTime(v);
    // seek 후 crossfade trigger 재계산 가능하게
    triggeredAtTrackIdRef.current = null;
    cancelCrossfade();
  }

  async function maybeAutoplayRecommendations() {
    if (!autoplayRecommendations) return false;
    if (!current) return false;
    if (repeat !== 'off') return false; // repeat 면 무한 루프 막힘
    // queue 의 마지막이면 → 유사곡 추천 큐 추가
    const isLast =
      shuffle && shuffleOrder.length === queue.length
        ? shuffleOrder.indexOf(index) === shuffleOrder.length - 1
        : index === queue.length - 1;
    if (!isLast) return false;
    const recs = await recommendSimilarTracks(current.id, 10);
    if (recs.length === 0) return false;
    const playable = recs.filter((r) => isPlayableUrl(r.audio_url));
    if (playable.length === 0) return false;
    // X6.80 — 큐에 이미 있는 곡 제외 (중복 연속재생 차단)
    // 추천 결과에 현재 큐 트랙이 포함되면 그대로 [...queue, ...playable] 시 동일곡 재생됨.
    const queueIds = new Set(queue.map((t) => t.id));
    const fresh = playable.filter((r) => !queueIds.has(r.id));
    if (fresh.length === 0) {
      if (import.meta.env.DEV) console.debug('[Player] autoplay: 추천곡 모두 큐에 이미 있음 → skip');
      return false;
    }
    // 기존 큐에 이어 붙임 + 첫 추천곡으로 점프
    const newQueue = [...queue, ...fresh];
    usePlayerStore.setState({
      queue: newQueue,
      index: queue.length,
      playing: true,
      currentTime: 0,
      shuffleOrder: shuffle ? [...shuffleOrder, ...fresh.map((_, i) => queue.length + i)] : [],
    });
    // 0091-fix — toast dedup (10분 윈도우, 큐 끝 반복 시 폭주 방지)
    const now = Date.now();
    if (now - lastRecommendToastAt >= RECOMMEND_TOAST_DEDUP_MS) {
      lastRecommendToastAt = now;
      toast.success('비슷한 분위기의 곡을 이어서 추천했어요');
    }
    return true;
  }

  function onEnded(e: React.SyntheticEvent<HTMLAudioElement>) {
    // active 가 ended 인 경우만 처리 (next-preload 가 어쩌다 끝난 경우 무시)
    if (e.currentTarget !== activeRef()) {
      console.debug('[player] ended ignored', { reason: 'not_active' });
      return;
    }

    // Phase 3-1 — onEnded 중복 발화 방지 (같은 트랙에서 500ms 이내 재발화 시 skip).
    // 일부 브라우저 (특히 iOS Safari · Chrome/Windows) 에서 seek/reset 후 ended 가
    // 두 번 fire 되어 next() 가 두 번 호출되는 케이스 차단.
    const nowMs = performance.now();
    const nowTrackId = current?.id ?? null;
    const lastEnded = lastEndedAtRef.current;
    if (lastEnded.trackId === nowTrackId && nowMs - lastEnded.ts < 500) {
      audioDebugWarn('[audio:engine:ended-lock] duplicate ended ignored', {
        trackId: nowTrackId,
        dtMs: Math.round(nowMs - lastEnded.ts),
      });
      return;
    }
    lastEndedAtRef.current = { trackId: nowTrackId, ts: nowMs };

    // 자연 종료 — 다음 트랙 변경 시 스킵으로 집계하지 않도록 표시.
    if (current) naturalEndRef.current = current.id;

    // 분석 이벤트는 crossfading 여부와 무관하게 항상 기록 (트랙 A 가 자연 종료한 사실은 동일)
    if (current && playlistContext?.type === 'catalog') {
      void recordPlayEvent({ trackId: current.id, playlistId: playlistContext.id, eventType: 'complete', played: duration || currentTime || 0, duration: duration || null, anonId: getAnonymousId() });
    }
    if (current) {
      void trackStream({
        user_id: userId,
        track_id: current.id,
        playlist_id: playlist?.id ?? null,
        listened_seconds: Math.floor(duration || currentTime || 0),
        completed: true,
        event_type: 'complete',
        player_volume: volume,
        player_muted: volume === 0,
      });
      // ALGO-2A — v2 shadow play_completed (fire-and-forget)
      void safeRecordStreamV2({ trackId: current.id, eventType: 'play_completed', playlistId: playlist?.id ?? null, volume, muted: volume === 0, listenedSeconds: Math.floor(duration || currentTime || 0) });
      // X4.3 — playback_events_v2 play_complete (자연 종료, parallel layer)
      void logPlaybackEventV2({
        trackId: current.id, eventType: 'play_complete',
        sessionId: pev2SessionRef.current,
        listenedSeconds: Math.floor(duration || currentTime || 0),
        trackDurationSeconds: duration || undefined,
        completionPercent: 100,
        volume, muted: volume === 0,
        playlistId: playlist?.id ?? undefined,
        anonymousId: getAnonymousId(),
      });
      void clearContinueListening(current.id, userId);
    }

    // X6.88 — crossfading=true 인데 active 가 ended 면 rAF tick 이 정지/stuck 가능.
    // 큐를 죽이지 않도록 force-complete 호출 → completeSwap 안에서 jumpTo 로 queue 진행.
    if (crossfading) {
      if (forceCompleteCrossfadeRef.current) {
        console.warn('[player] ended handled — forcing stuck crossfade swap');
        forceCompleteCrossfadeRef.current('active_ended');
        return; // completeSwap 이 jumpTo 호출. next() 별도 호출 X.
      }
      // forceCompleteRef 가 비어있는데 crossfading=true: state 불일치 (정상 swap 직후
      // setState 직전 race 등). fall through 해서 next() 가 처리.
      console.warn('[player] ended with crossfading=true but no force ref — falling through to next()');
    }
    console.debug('[player] ended handled — natural completion');

    // 자동 이어추천이 큐를 늘렸으면 next() 가 자연스럽게 동작 (마지막 → 새 곡)
    const endedId = current?.id ?? null;
    // 28 — **다음 곡으로 넘어가는 일은 추천 RPC 의 성공에 걸려 있으면 안 된다.**
    //
    // 예전에는 `.then()` 하나뿐이었다. maybeAutoplayRecommendations 는 내부에서
    // recommendSimilarTracks RPC 를 await 하는데, 그게 거부되면(네트워크 끊김,
    // 타임아웃, 5xx) then 이 영영 실행되지 않아 **next() 가 호출되지 않는다.**
    // 큐가 멈추고 unhandled rejection 만 남는다. 무인 매장에서는 그대로 무음이다.
    //
    // 브랜드 플레이어는 repeat='all' 이라 RPC 앞에서 먼저 return false 하므로
    // 오늘 숙대가 이 경로에 노출돼 있지는 않다. 그래도 고친다 — 재생은 관측보다
    // 우선이고(PLAYBACK > TELEMETRY), repeat 는 전역 상태라 언제든 'off' 가 될 수 있다.
    const advance = (added: boolean) => {
      if (added) return;
      // await 도중 사용자가 next/prev/트랙변경을 했으면 중복 진행 금지 (stale closure 방어)
      const st = usePlayerStore.getState();
      if (endedId !== null && st.queue[st.index]?.id !== endedId) return;
      // BRAND-PLAYLIST-ROTATION-4C — 자연 종료임을 명시. 마지막 재생순번/단일 트랙이면
      // playerStore.next 가 Cycle 완료 Signal 을 emit 한다(수동 next 는 emit 안 함).
      next({ cause: 'audio_ended' });
    };
    void maybeAutoplayRecommendations().then(advance, (err) => {
      // 추천이 실패했을 뿐이다. 큐는 그대로 진행한다.
      recordFlightEvent('AUTOPLAY_RECOMMEND_FAILED', {
        extra: { message: err instanceof Error ? err.message.slice(0, 120) : 'unknown' },
      });
      advance(false);
    });
    checkAudioHealth('ended');
  }

  function onError(e: React.SyntheticEvent<HTMLAudioElement>) {
    if (e.currentTarget !== activeRef()) return;
    if (!playable) return;
    const target = e.currentTarget;
    const err = target.error;
    const codeName = err ? (MEDIA_ERROR_CODES[err.code] ?? `code=${err.code}`) : 'UNKNOWN';
    // 오프라인 캐시본(blob:)으로 재생하다 실패 → 손상된 캐시로 보고 폐기한다.
    // 그대로 두면 무인 매장에서 그 곡이 돌아올 때마다 계속 실패한다. 폐기하면
    // 다음 차례에 네트워크로 다시 받아 스스로 복구된다.
    if ((target.currentSrc || target.src).startsWith('blob:') && current?.audio_url) {
      void dropCachedAudio(current.audio_url);
    }
    // 곡이 중간에 끊긴 기록 — 숙대점에서 20초짜리 세션 272건의 원인을 못 찾았던 공백을 메운다.
    if (businessMode) {
      void logPlaybackDiagnostic('track_cut_short', {
        reason: navigator.onLine ? 'media_error' : 'network',
        playerMode: 'store',
        context: {
          trackId: current?.id ?? null,
          playedSeconds: Math.round(target.currentTime),
          durationSeconds: Number.isFinite(target.duration) ? Math.round(target.duration) : null,
          errorCode: err?.code ?? null,
          codeName,
          readyState: target.readyState,
          networkState: target.networkState,
        },
      });
    }
    flushFlightRecorderRef.current('media_error', codeName);
    // 게이트 없는 실패 기록. 릴리스 APK 에는 주소창이 없어 ?audioDebug=1 을 켤 수
    // 없는데, 정작 기기에서만 나는 실패가 여기다. 중복은 playbackDiag 가 막는다.
    // 소리가 안 난 채 끝난 사건 — 여기까지의 구간이 곧 "어디서 수십 초를 썼나" 다.
    perfFlush();
    breadcrumb('media-error', {
      track: current?.id ?? '—', code: err?.code ?? '—', codeName, activeIdx,
    });
    logPlaybackDiag({
      stage: 'media-error',
      trackId: current?.id ?? null,
      playlistId: playlist?.id ?? null,
      sourceType: playlistContext?.type ?? null,
      queueIndex: index,
      failedTrack: current ? isTrackFailed(current.id) : null,
      recovery: isPermanentMediaError(err?.code) ? 'mark-failed' : 'recovery-manager',
      audio: target,
      extra: {
        activeIdx,
        crossfading,
        storePlaying: playing,
        online: typeof navigator !== 'undefined' ? navigator.onLine : '—',
      },
    });
    // Phase 4-1 — Recovery Manager 위임 (Network 는 play retry · Decode/SrcNotSupported 는 log+toast).
    // 기존 재시도 로직 (아래) 은 유지 · Recovery Manager 는 병행 진입점.
    void recoverAudioRef.current?.('media-error', { errorCode: err?.code, codeName });
    // iOS Safari 실기기 원격 디버깅용 — 프로덕션에서도 항상 상세 로그(에러는 드물어 spam 아님).
    // codeName=SRC_NOT_SUPPORTED/DECODE 이면 코덱/컨테이너 문제(예: iOS 가 못 읽는 WAV).
     
    // iOS Safari 실기기 디버깅용 상세 로그 (track/src/code/networkState/readyState/시간/상태/UA)
    audioDebugWarn('[audio:error]', {
      id: current?.id,
      title: current?.title,
      audio_url: current?.audio_url,
      code: err?.code,
      codeName,
      message: err?.message,
      networkState: target.networkState, // 3=NO_SOURCE
      readyState: target.readyState,     // 0=HAVE_NOTHING
      currentTime: target.currentTime,
      duration: target.duration,
      paused: target.paused,
      ended: target.ended,
      currentSrc: target.currentSrc || target.src,
      online: typeof navigator !== 'undefined' ? navigator.onLine : null,
      ua: typeof navigator !== 'undefined' ? navigator.userAgent : '',
      playing,
    });

    usePlaybackHealthStore.getState().reportPlaybackError(codeName);

    // X4.3.1 — playback_events_v2 player_error (parallel layer)
    if (current) {
      void logPlaybackEventV2({
        trackId: current.id, eventType: 'player_error',
        sessionId: pev2SessionRef.current,
        trackDurationSeconds: current.duration ?? undefined,
        playlistId: playlist?.id ?? undefined,
        volume, muted: volume === 0,
        anonymousId: getAnonymousId(),
        evidence: {
          code: err?.code ?? null, code_name: codeName,
          message: err?.message ?? null,
          network_state: target.networkState,
          ready_state: target.readyState,
          audio_url: current.audio_url ?? null,
          current_time: target.currentTime,
          online: typeof navigator !== 'undefined' ? navigator.onLine : null,
        },
      });
    }

    // NETWORK(코드2): 스트리밍 중간 끊김 → 자동 재시도.
    // X6.62: 매장모드 3회 (지수 백오프), 일반 사용자 1회.
    // 자동 다음곡/토스트 없이 조용히 복구 시도. 한도 후에도 실패하면 아래 정지 로직.
    const maxRetries = businessMode ? 3 : 1;
    const retryCount = networkRetriedRef.current.get(current?.id ?? '') ?? 0;
    if (err?.code === 2 && current && playing && retryCount < maxRetries) {
      networkRetriedRef.current.set(current.id, retryCount + 1);
      const resumeAt = target.currentTime || currentTime || 0;
      const backoffMs = retryCount === 0 ? 0 : 1000 * Math.pow(2, retryCount - 1); // 0/1000/2000ms

      console.warn('[audio] NETWORK 오류 — 자동 재시도', { id: current.id, title: current.title, resumeAt, retry: retryCount + 1, max: maxRetries, backoffMs });
      const doRetry = () => {
        try {
          target.load();
          const onceCanPlay = () => {
            target.removeEventListener('canplay', onceCanPlay);
            try {
              if (resumeAt > 0 && Number.isFinite(target.duration) && resumeAt < target.duration) {
                target.currentTime = resumeAt;
              }
            } catch { /* noop */ }
            const pr = observePlay(target.play(), 'network-retry', target);
            if (pr && typeof pr.catch === 'function') pr.catch(() => { /* 다음 onError 가 처리 */ });
          };
          target.addEventListener('canplay', onceCanPlay, { once: true });
        } catch { /* noop */ }
      };
      if (backoffMs > 0) {
        window.setTimeout(doRetry, backoffMs);
      } else {
        doRetry();
      }
      return; // 정지/토스트 없이 재시도
    }

    // X6.67 — NETWORK 재시도 한도 초과 (code=2 인데 retry < max 분기에 안 들어옴 = 모두 소진).
    // 매장 무인환경에서 한 트랙이 maxRetries 만큼 실패 = 진짜 장애. Sentry alert.
    if (err?.code === 2 && businessMode && current && retryCount >= maxRetries) {
      void captureBusinessError(new Error('NETWORK_RETRY_EXHAUSTED'), 'player.network_retry_exhausted', {
        trackId: current.id, title: current.title,
        audioUrl: current.audio_url,
        retries: retryCount, max: maxRetries,
        readyState: target.readyState, networkState: target.networkState,
        online: typeof navigator !== 'undefined' ? navigator.onLine : null,
        queueLength: queue.length,
      });
    }

    // 디코딩/포맷 문제로 확정된 트랙 표시 (자동 스킵엔 쓰지 않고, 재시도 시 정리됨)
    const isPermanent = isPermanentMediaError(err?.code);
    if (current && isPermanent) {
      breadcrumb('mark-failed', { track: current.id, code: err?.code ?? '—', codeName });
      markTrackFailed(current.id);
      // 반복 실패 누적 — 열 번 건너뛰어진 음원은 앱에서 내린다(failedTracks.ts).
      if (recordFailureSkip(current.id)) {
        console.warn('[audio] 반복 실패로 앱에서 제외', {
          id: current.id, title: current.title, skips: BLOCK_AFTER_SKIPS,
        });
      }
    }

    // ── BRAND-PLAYER-UNATTENDED-RECOVERY-1 ────────────────────────────────
    // 매장/브랜드 플레이어는 손댈 사람이 없는 무인 환경이다. 여기서 pause() 를 부르면
    // store.playing=false 가 되고, 그 순간 자동 복구가 전부 죽는다:
    //   · health monitor 의 모든 감지 조건이 state.playing===true 를 요구
    //   · Recovery Manager 의 shouldAttemptPlay() 가 store.playing 을 보고 차단
    //   · useWakeLock 이 풀려 화면이 꺼짐
    // 실제로 프로덕션에서 브랜드 플레이어 세션이 heartbeat 는 계속 보내면서
    // 같은 곡에 2일간 멈춰 있는 사례가 확인됐다. 그래서 매장모드에서는 정지시키지 않고
    // 다음 곡으로 넘겨 음악을 이어간다.
    //
    // X6.62 는 영구 오류(DECODE/SRC_NOT_SUPPORTED)만 자동 스킵했는데, 매장에서 가장
    // 흔한 실패는 Wi-Fi 순간 끊김(NETWORK, code=2)이다. 재시도를 모두 소진한 네트워크
    // 오류도 같이 넘긴다.
    const networkExhausted = err?.code === 2 && retryCount >= maxRetries;
    const autoSkip = shouldAutoSkipUnattended({
      businessMode, playing, errorCode: err?.code, retryCount, maxRetries,
    });
    if (current && autoSkip) {
      const failedId = current.id;
      if (autoSkipPendingIdRef.current !== failedId) {
        autoSkipPendingIdRef.current = failedId;
        autoSkipStreakRef.current += 1;
        // 전 곡이 실패하는 전면 장애면 큐를 3초마다 무한 순회하게 된다.
        // 연속 5회부터는 30초 간격으로 물러나서 복구를 기다린다.
        const streak = autoSkipStreakRef.current;
        const delayMs = autoSkipDelayMs(streak);

        console.warn('[audio] 매장모드 재생 실패 — 자동 다음곡', {
          id: failedId, codeName, isPermanent, networkExhausted, streak, delayMs,
        });
        void captureBusinessError(
          new Error(isPermanent ? 'PERMANENT_AUDIO_ERROR_AUTO_SKIPPED' : 'NETWORK_AUDIO_ERROR_AUTO_SKIPPED'),
          'player.auto_skip_business',
          {
            trackId: failedId, title: current.title, audioUrl: current.audio_url,
            codeName, code: err?.code ?? null, queueLength: queue.length,
            retries: retryCount, streak,
          },
        );

        window.setTimeout(() => {
          autoSkipPendingIdRef.current = null;
          const st = usePlayerStore.getState();
          // 그 사이 사용자가 곡을 바꿨거나 직접 멈췄으면 개입하지 않는다.
          if (st.queue[st.index]?.id !== failedId) return;
          if (st.queue.length > 1) {
            st.next({ cause: 'manual_next' });
          } else {
            // 큐가 1곡뿐이면 넘길 곳이 없다 — 같은 곡을 처음부터 다시 시도.
            // 트랙 id 가 안 바뀌므로 errored 자동 리셋(트랙 변경 effect)이 안 걸린다. 직접 푼다.
            setErrored(false);
            lastTrackIdRef.current = null;   // src 재설정 + load 유도
            usePlayerStore.setState({ currentTime: 0, pendingSeekSec: null });
          }
          usePlayerStore.setState({ playing: true });
        }, delayMs);
      }

      // 매장모드에서는 pause() 하지 않는다. playing=true 를 유지해야
      // health monitor / Recovery Manager / wake lock 이 계속 살아 있다.
      setErrored(true);
      return;
    }

    // 재생 에러 = "곡 종료"가 아니다 → 다음 곡으로 자동 이동하지 않고 현재 곡에서 정지.
    // (preload 단계 !playing 에러는 조용히 에러 표시만)
    setErrored(true);
    if (playing) pause();
    if (!playing) return;

    // 에러 토스트는 3초 디바운스로 1개만 노출 (연속 실패해도 토스트 스택 안 쌓임)
    const now = Date.now();
    if (now - lastErrorToastAt >= ERROR_TOAST_DEBOUNCE_MS) {
      lastErrorToastAt = now;
      const path = typeof window !== 'undefined' ? window.location.pathname : '';
      const isOperatorContext = /^\/(admin|artist)/.test(path);
      if (isPermanent) {
        toast.error(
          isOperatorContext
            ? `이 음원은 브라우저에서 재생할 수 없는 형식이거나 업로드 문제입니다. 재업로드/재검수가 필요합니다. [${codeName}]`
            : '이 음원을 재생할 수 없어요. ▶ 다시 누르면 재시도하거나 다른 곡을 선택해주세요.',
        );
      } else if (err?.code === 2) {
        toast.error('네트워크/파일 접근 오류로 재생이 중단됐어요. ▶ 다시 누르면 재시도해요.');
      } else {
        toast.error(`재생에 실패했어요 (${codeName}). ▶ 다시 누르면 재시도해요.`);
      }
    }
    // 자동 next 제거 — 현재 곡 정지 유지(플레이리스트 자동 스킵 방지).
  }

  function cycleRepeat() {
    setRepeat(repeat === 'off' ? 'all' : repeat === 'all' ? 'one' : 'off');
  }

  function handlePlayBtn() {
    if (!current) return;
    if (!playable) {
      // 자동으로 다음 곡으로 넘기지 않음 — 사용자가 직접 곡을 선택하게 안내만.
      toast.info('이 트랙은 음원이 등록되지 않았어요.');
      return;
    }
    // 에러 상태에서 ▶ 다시 누르면 동일 곡 재시도 (실패 마크 해제 + 강제 재로드).
    if (errored) {
      clearTrackFailure(current.id);
      networkRetriedRef.current.delete(current.id); // 수동 재시도 시 네트워크 자동재시도 한도 초기화
      setErrored(false);
      lastTrackIdRef.current = null; // 트랙 변경으로 간주 → src 재설정/load/재생
      play();
      return;
    }
    toggle();
  }

  function handlePrev() {
    prevPressedRef.current = true; // 이전 버튼 = 스킵 아님
    cancelCrossfade();
    prev();
  }
  function handleNext() {
    skipReasonRef.current = 'manual_skip'; // 다음 버튼 = 스킵
    cancelCrossfade();
    next();
  }

  return (
    <>
      {/* dual audio — 둘 다 마운트, src 는 동적으로 */}
      <audio
        key={`audio-A-${audioGeneration}`}
        ref={setAudioARef}
        preload="metadata"
        onTimeUpdate={onTimeUpdate}
        onLoadedMetadata={onLoadedMetadata}
        onDurationChange={onDurationChange}
        onCanPlay={onCanPlay}
        onEnded={onEnded}
        onError={onError}
        playsInline
      />
      {/* Phase 4-2 — Debug-gated Diagnostics Dashboard. isAudioDebugEnabled() OFF 이면 null. */}
      <AudioDiagnosticsDashboard
        audioARef={audioARef}
        audioBRef={audioBRef}
        getActiveIdx={() => activeIdx}
        getPlaying={() => playing}
        getCrossfading={() => crossfading}
        getSinkReady={() => sinkReady}
        getCurrentTrackId={() => current?.id ?? null}
        getCurrentTrackTitle={() => current?.title ?? null}
        getRecoverySummary={getRecoverySummary}
        getRecoveryHistory={getRecoveryHistory}
        getLongRunSummary={getLongRunSummary}
        getLifecycleSummary={getLifecycleSummary}
        getSessionSummary={getSessionSummary}
        getInvalidStateSummary={getInvalidStateSummary}
        getBurnInSummary={getBurnInSummary}
        maybeLogBurnInSummary={maybeLogBurnInSummary}
      />
      <audio
        key={`audio-B-${audioGeneration}`}
        ref={setAudioBRef}
        preload="metadata"
        onTimeUpdate={onTimeUpdate}
        onLoadedMetadata={onLoadedMetadata}
        onDurationChange={onDurationChange}
        onCanPlay={onCanPlay}
        onEnded={onEnded}
        onError={onError}
        playsInline
      />

      {/* 재생 바 (리뉴얼).
          - 모바일·앱: 하단탭 위 미니 플레이어(높이 약 60). 앱(.native-shell)은 폭이 넓어도 이쪽만 쓴다(index.css).
          - 데스크톱 웹: 사이드바 오른쪽 전체 폭, 높이 88 의 재생 바.
          두 모양 모두 위에 있는 기존 함수(handlePlayBtn / handlePrev / handleNext / onSeek / setVolume …)만
          부른다. 오디오 엘리먼트·재생 상태·복구 로직은 바뀌지 않았다 — 바뀐 것은 그리는 모양뿐. */}
      <div ref={playerBarRef as React.RefObject<HTMLDivElement>}
        className="app-player fixed inset-x-0 z-20 mx-auto max-w-3xl pl-[max(0.75rem,env(safe-area-inset-left))] pr-[max(0.75rem,env(safe-area-inset-right))] sm:pl-[max(1rem,env(safe-area-inset-left))] sm:pr-[max(1rem,env(safe-area-inset-right))] lg:left-60 lg:right-0 lg:max-w-none lg:px-6">
        <div className="player-mini lg:hidden">
        <button
          onClick={() => setExpanded(true)}
          className="group relative flex h-[60px] w-full items-center gap-3 overflow-hidden rounded-xl bg-bg-card px-2 shadow-elevated ring-1 ring-line/10"
          aria-label="플레이어 크게 보기"
        >
          {/* 진행도 — 카드 아래쪽 얇은 선 */}
          <div className="pointer-events-none absolute inset-x-0 bottom-0 h-0.5 bg-ink/10">
            <div
              className="h-full bg-accent transition-[width] duration-200 ease-out"
              style={{ width: duration > 0 ? `${Math.min(100, (currentTime / duration) * 100)}%` : '0%' }}
            />
          </div>
          <div className="relative h-11 w-11 shrink-0 overflow-hidden rounded-md">
            <AutoCover
              title={current.title}
              category={playlist?.category}
              imageUrl={current.cover_url}
              size="sm"
            />
          </div>
          <div className="relative min-w-0 flex-1 text-left">
            <p className="flex items-center gap-1 truncate text-[14px] font-semibold text-ink">
              {!playable && <AlertCircle size={11} className="shrink-0 text-yellow-500" />}
              {crossfading && <Activity size={11} className="shrink-0 animate-pulse text-accent" />}
              {current.title}
            </p>
            <p className="truncate text-[12px] text-ink-dim">
              {!playable ? '음원 준비중' : (current.artist ?? '—')}
            </p>
          </div>
          <button
            onClick={(e) => {
              e.stopPropagation();
              handlePlayBtn();
            }}
            className="relative flex h-10 w-10 items-center justify-center rounded-full bg-accent text-white transition-colors hover:bg-accent-soft disabled:opacity-50"
            aria-label={playing ? '일시정지' : '재생'}
            disabled={errored}
          >
            {playing ? <Pause size={16} fill="currentColor" /> : <Play size={16} fill="currentColor" className="ml-0.5" />}
          </button>
          {/* 0078 — 미니 플레이어 볼륨 버튼 (popover 는 outer button 밖에 sibling 으로) */}
          <button
            ref={volumeBtnRef}
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              setVolumePopover((v) => !v);
            }}
            className="relative flex h-10 w-10 items-center justify-center text-ink-mute hover:text-ink"
            aria-label="볼륨 조절"
            aria-expanded={volumePopover}
            aria-haspopup="dialog"
          >
            {volume === 0 ? (
              <VolumeX size={18} />
            ) : volume < 0.5 ? (
              <Volume1 size={18} />
            ) : (
              <Volume2 size={18} />
            )}
          </button>
          <button
            onClick={(e) => {
              e.stopPropagation();
              handleNext();
            }}
            className="relative hidden h-10 w-10 items-center justify-center text-ink-mute hover:text-ink sm:flex"
            aria-label="다음 곡"
          >
            <SkipForward size={18} />
          </button>
        </button>
        {/* 0078 — 볼륨 popover: outer button 외부 sibling 으로 (overflow-hidden 회피) */}
        {volumePopover && (
          <div
            ref={volumePopoverRef}
            role="dialog"
            aria-label="볼륨 조절"
            className="absolute right-3 bottom-full mb-2 z-30 flex items-center gap-2 rounded-2xl bg-bg-card p-3 shadow-elevated ring-1 ring-line/15 backdrop-blur sm:right-4"
            style={{ minWidth: 220 }}
          >
            <button
              type="button"
              onClick={toggleMute}
              aria-label={volume === 0 ? '음소거 해제' : '음소거'}
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-ink-mute hover:bg-bg-hover hover:text-ink"
            >
              {volume === 0 ? <VolumeX size={16} /> : <Volume2 size={16} />}
            </button>
            <input
              type="range"
              min={0}
              max={1}
              step={0.01}
              value={volume}
              onChange={(e) => setVolume(Number(e.target.value))}
              aria-label="볼륨 슬라이더"
              className="h-1.5 flex-1 cursor-pointer appearance-none rounded-full bg-ink/15 accent-accent"
            />
            <span className="w-9 shrink-0 text-right font-mono text-[11px] text-ink-mute tabular-nums">
              {Math.round(volume * 100)}
            </span>
          </div>
        )}
        {/* X6.79 — iOS/iPadOS Safari 는 audio.volume setter 를 무시 (WebKit 정책).
            매장 iPad 에서 슬라이더 안 먹힘 문제 안내. 데스크탑/안드로이드 정상. */}
        {volumePopover && isIOSVolumeLocked() && (
          <div className="px-3 py-1 text-[10px] leading-tight text-amber-700 dark:text-amber-300">
            ⚠️ iPhone/iPad 에서는 슬라이더가 작동하지 않습니다.
            기기 측면 <b>볼륨 ↑↓ 하드웨어 버튼</b> 으로 조절해주세요.
          </div>
        )}
        </div>

        {/* 데스크톱 재생 바 — 왼쪽 곡 정보 · 가운데 재생 조작+진행 · 오른쪽 볼륨·대기열 */}
        <div className="player-desktop -mx-6 hidden h-[88px] items-center gap-6 border-t border-line/10 bg-bg px-6 lg:flex">
          <div className="flex w-[28%] min-w-0 items-center gap-3">
            <button
              type="button"
              onClick={() => setExpanded(true)}
              className="h-14 w-14 shrink-0 overflow-hidden rounded-md"
              aria-label="플레이어 크게 보기"
            >
              <AutoCover title={current.title} category={playlist?.category} imageUrl={current.cover_url} size="sm" />
            </button>
            <div className="min-w-0">
              <p className="flex items-center gap-1 truncate text-[14px] font-semibold text-ink">
                {!playable && <AlertCircle size={12} className="shrink-0 text-yellow-500" />}
                {crossfading && <Activity size={12} className="shrink-0 animate-pulse text-accent" />}
                {current.title}
              </p>
              <p className="truncate text-[13px] text-ink-dim">
                {!playable ? '음원 준비중' : (current.artist ?? '—')}
              </p>
            </div>
            <span className="shrink-0 text-ink-mute">
              <TrackLikeButton trackId={current.id} track={current} size={16} stopPropagation={false} />
            </span>
          </div>

          <div className="mx-auto flex max-w-[640px] flex-1 flex-col items-center gap-1">
            <div className="flex items-center gap-5">
              <button
                type="button"
                onClick={() => setShuffle(!shuffle)}
                className={`p-1 transition-colors ${shuffle ? 'text-accent' : 'text-ink-mute hover:text-ink'}`}
                aria-label="셔플"
                aria-pressed={shuffle}
              >
                <Shuffle size={18} />
              </button>
              <button type="button" onClick={handlePrev} className="p-1 text-ink-mute hover:text-ink" aria-label="이전 곡">
                <SkipBack size={20} fill="currentColor" />
              </button>
              <button
                type="button"
                onClick={handlePlayBtn}
                className="flex h-10 w-10 items-center justify-center rounded-full bg-accent text-white transition-colors hover:bg-accent-soft disabled:opacity-50"
                aria-label={playing ? '일시정지' : '재생'}
                disabled={errored}
              >
                {playing ? <Pause size={18} fill="currentColor" /> : <Play size={18} fill="currentColor" className="ml-0.5" />}
              </button>
              <button type="button" onClick={handleNext} className="p-1 text-ink-mute hover:text-ink" aria-label="다음 곡">
                <SkipForward size={20} fill="currentColor" />
              </button>
              <button
                type="button"
                onClick={cycleRepeat}
                className={`p-1 transition-colors ${repeat !== 'off' ? 'text-accent' : 'text-ink-mute hover:text-ink'}`}
                aria-label="반복"
              >
                {repeat === 'one' ? <Repeat1 size={18} /> : <Repeat size={18} />}
              </button>
            </div>
            <div className="flex w-full items-center gap-2 text-[11px] tabular-nums text-ink-dim">
              <span className="w-10 shrink-0 text-right">{formatTime(currentTime)}</span>
              <input
                type="range"
                min={0}
                max={duration || 0}
                value={currentTime}
                onChange={onSeek}
                step={0.1}
                aria-label="재생 위치"
                disabled={!playable || !duration}
                style={{
                  ['--progress' as string]: duration ? `${(currentTime / duration) * 100}%` : '0%',
                }}
                className="seekbar-accent flex-1"
              />
              <span className="w-10 shrink-0">{formatTime(duration)}</span>
            </div>
          </div>

          <div className="flex w-[28%] items-center justify-end gap-2 text-ink-mute">
            <button
              type="button"
              onClick={() => {
                setExpanded(true);
                setShowQueue(true);
              }}
              className="p-1.5 hover:text-ink"
              aria-label="대기열"
            >
              <ListMusic size={18} />
            </button>
            <button type="button" onClick={toggleMute} className="p-1.5 hover:text-ink" aria-label={volume === 0 ? '음소거 해제' : '음소거'}>
              {volume === 0 ? <VolumeX size={18} /> : volume < 0.5 ? <Volume1 size={18} /> : <Volume2 size={18} />}
            </button>
            <input
              type="range"
              min={0}
              max={1}
              step={0.01}
              value={volume}
              onChange={(e) => setVolume(Number(e.target.value))}
              aria-label="볼륨"
              style={{ ['--progress' as string]: `${volume * 100}%` }}
              className="seekbar-accent w-24"
            />
            <button type="button" onClick={() => setExpanded(true)} className="p-1.5 hover:text-ink" aria-label="플레이어 크게 보기">
              <ChevronUp size={18} />
            </button>
          </div>
        </div>
      </div>

      {/* Expanded player overlay */}
      {expanded && (
        <div ref={expandedRef} role="dialog" aria-modal="true" aria-label="확장된 플레이어" className="fixed inset-0 z-40 flex flex-col bg-bg pt-safe pb-safe animate-slide-up">
          <div
            className="pointer-events-none absolute inset-0 scale-110 opacity-60 blur-3xl"
            style={gradientStyle(playlist?.category || current.title)}
          />
          <div className="pointer-events-none absolute inset-0 bg-gradient-to-b from-transparent via-bg/40 to-bg" />

          <div className="relative flex items-center justify-between px-5 py-3">
            <button
              onClick={() => setExpanded(false)}
              className="flex h-9 w-9 items-center justify-center rounded-full bg-ink/5 backdrop-blur"
              aria-label="닫기"
            >
              <ChevronDown size={20} />
            </button>
            <div className="text-center">
              <p className="text-[11px] uppercase tracking-wider text-ink-mute">
                {playlist?.title ?? '재생 중'}
              </p>
              {crossfadeEnabled && crossfadeSeconds > 0 && (
                <p className="mt-0.5 inline-flex items-center gap-1 rounded-full bg-accent/15 px-2 py-0.5 text-[9px] font-bold uppercase tracking-wider text-accent">
                  <Activity size={9} /> Crossfade {crossfadeSeconds}s
                </p>
              )}
            </div>
            <button
              onClick={() => setShowQueue(true)}
              className="flex h-9 w-9 items-center justify-center rounded-full bg-ink/5 backdrop-blur"
              aria-label="대기열"
            >
              <ListMusic size={18} />
            </button>
          </div>

          <div className="relative flex flex-1 flex-col items-center justify-center gap-6 px-8">
            <div className="relative aspect-square w-full max-w-xs">
              <div
                className="pointer-events-none absolute inset-0 -z-0 scale-105 rounded-3xl opacity-70 blur-3xl"
                style={gradientStyle(playlist?.category || current.title)}
                aria-hidden
              />
              <div className="relative overflow-hidden rounded-3xl shadow-elevated ring-1 ring-line/15 h-full w-full">
                <AutoCover
                  title={current.title}
                  category={playlist?.category}
                  imageUrl={current.cover_url}
                  size="xl"
                />
              </div>
            </div>

            <div className="w-full max-w-xs text-center">
              <h2 className="text-2xl font-extrabold tracking-tight text-ink">
                {current.title}
              </h2>
              <p className="mt-1 text-sm text-ink-mute">{current.artist ?? '—'}</p>
              <div className="mt-3 flex items-center justify-center gap-2">
                <span className="rounded-full bg-ink/5 ring-1 ring-line/15 backdrop-blur">
                  <TrackLikeButton
                    trackId={current.id}
                    track={current}
                    size={16}
                    stopPropagation={false}
                  />
                </span>
                <ShareButton
                  title={`듣다 — ${current.title}`}
                  text={current.artist ?? '지금 듣고 있는 곡'}
                  url={trackShareUrl(current.id)}
                  targetType="track"
                  targetId={current.id}
                  variant="icon"
                  className="border-0 bg-ink/5 backdrop-blur ring-line/15 text-ink hover:text-ink"
                />
                <AddToPlaylistButton trackId={current.id} variant="player" className="!bg-ink/5 !text-ink !ring-line/15" />
                {/* 음원 신고 (App Store 지침 1.2 — 아티스트가 올린 콘텐츠) */}
                <ReportButton targetType="track" targetId={current.id} targetName={`${current.title}${current.artist ? ` — ${current.artist}` : ''}`} variant="player" />
                {/* X6.72 — 매장 모드 1-click 제외 (business 플랜만, 클라이언트 가드는 컴포넌트 내부) */}
                <BusinessExcludeButton trackId={current.id} variant="expanded" />
                {!playable && (
                  <span className="inline-flex items-center gap-1 rounded-full bg-yellow-500/25 px-2 py-1 text-[11px] text-slate-900 dark:text-yellow-200 ring-1 ring-yellow-300/30">
                    <AlertCircle size={11} /> 음원 준비중
                  </span>
                )}
              </div>
            </div>

            <div className="w-full max-w-xs space-y-1.5">
              <input
                type="range"
                min={0}
                max={duration || 0}
                value={currentTime}
                onChange={onSeek}
                step={0.1}
                aria-label="재생 위치"
                disabled={!playable || !duration}
                style={{
                  ['--progress' as string]: duration ? `${(currentTime / duration) * 100}%` : '0%',
                }}
                className="seekbar-accent"
              />
              <div className="flex justify-between text-[11px] text-ink-mute">
                <span>{formatTime(currentTime)}</span>
                <span>{formatTime(duration)}</span>
              </div>
            </div>

            <div className="flex items-center gap-6">
              <button
                onClick={() => setShuffle(!shuffle)}
                className={`p-2 transition ${shuffle ? 'text-accent' : 'text-ink-mute hover:text-ink'}`}
                aria-label="셔플"
              >
                <Shuffle size={20} />
              </button>
              <button onClick={handlePrev} className="p-2 text-ink" aria-label="이전 곡">
                <SkipBack size={28} fill="currentColor" />
              </button>
              <button
                onClick={handlePlayBtn}
                className="flex h-16 w-16 items-center justify-center rounded-full bg-accent text-white shadow-2xl ring-1 ring-white/20 transition hover:scale-105 hover:bg-accent-soft disabled:opacity-50"
                aria-label={playing ? '일시정지' : '재생'}
                disabled={errored}
              >
                {playing ? (
                  <Pause size={26} fill="currentColor" />
                ) : (
                  <Play size={26} fill="currentColor" className="ml-0.5" />
                )}
              </button>
              <button onClick={handleNext} className="p-2 text-ink" aria-label="다음 곡">
                <SkipForward size={28} fill="currentColor" />
              </button>
              <button
                onClick={cycleRepeat}
                className={`p-2 transition ${repeat !== 'off' ? 'text-accent' : 'text-ink-mute hover:text-ink'}`}
                aria-label="반복"
              >
                {repeat === 'one' ? <Repeat1 size={20} /> : <Repeat size={20} />}
              </button>
            </div>

            <div className="flex w-full max-w-xs items-center gap-2 text-ink-mute">
              <button onClick={toggleMute} aria-label={volume === 0 ? '음소거 해제' : '음소거'}>
                {volume === 0 ? <VolumeX size={16} /> : <Volume2 size={16} />}
              </button>
              <input
                type="range"
                min={0}
                max={1}
                step={0.01}
                value={volume}
                onChange={(e) => setVolume(Number(e.target.value))}
                aria-label="볼륨"
              />
            </div>
          </div>

          {showQueue && (
            <div className="absolute inset-0 z-10 flex flex-col bg-bg/95 backdrop-blur-2xl pt-safe pb-safe animate-slide-up">
              <div className="flex items-center justify-between border-b border-line/10 px-5 py-3">
                <div>
                  <p className="text-[11px] uppercase tracking-wider text-ink-mute">재생 중</p>
                  <h3 className="text-base font-semibold">{playlist?.title ?? '대기열'}</h3>
                </div>
                <button
                  onClick={() => setShowQueue(false)}
                  className="flex h-9 w-9 items-center justify-center rounded-full bg-ink/5"
                  aria-label="닫기"
                >
                  <ChevronDown size={20} />
                </button>
              </div>
              <ul className="flex-1 overflow-y-auto divide-y divide-line/10 px-3 py-2">
                {queue.map((t, i) => {
                  const tPlayable = isPlayableUrl(t.audio_url);
                  const isCurrent = i === index;
                  return (
                    <li
                      key={t.id}
                      onClick={() => {
                        if (i !== index) skipReasonRef.current = 'select_other'; // 다른 곡 선택 = 스킵
                        cancelCrossfade();
                        jumpTo(i);
                        setShowQueue(false);
                      }}
                      className={`flex cursor-pointer items-center gap-3 rounded-lg px-3 py-2.5 transition ${
                        isCurrent ? 'bg-accent/15 text-accent' : 'hover:bg-ink/5'
                      } ${!tPlayable ? 'opacity-60' : ''}`}
                    >
                      <div className="w-6 text-right text-xs text-ink-dim">
                        {isCurrent ? (
                          <span className="text-accent">♪</span>
                        ) : (
                          i + 1
                        )}
                      </div>
                      <div className="h-9 w-9 shrink-0 overflow-hidden rounded-md">
                        <AutoCover
                          title={t.title}
                          category={playlist?.category}
                          imageUrl={t.cover_url}
                          size="sm"
                          showInitial={false}
                        />
                      </div>
                      <div className="min-w-0 flex-1">
                        <p className="truncate text-sm font-medium">{t.title}</p>
                        <p className="truncate text-xs text-ink-mute">
                          {!tPlayable ? '음원 준비중' : (t.artist ?? '—')}
                        </p>
                      </div>
                      {t.duration && (
                        <span className="text-xs text-ink-dim">{formatTime(t.duration)}</span>
                      )}
                      {tPlayable && (
                        <AddToPlaylistButton trackId={t.id} variant="bare" size={16} className="text-ink-mute" />
                      )}
                      {/* X6.74: 큐에서 직접 매장 제외 (현재 재생 외 트랙, business 한정 — 내부에서 가드) */}
                      {!isCurrent && (
                        <BusinessExcludeButton trackId={t.id} variant="compact" skipAfter={false} />
                      )}
                    </li>
                  );
                })}
              </ul>
            </div>
          )}
        </div>
      )}
    </>
  );
}
