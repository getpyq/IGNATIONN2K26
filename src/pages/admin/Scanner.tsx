import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  Html5Qrcode,
  Html5QrcodeSupportedFormats,
} from 'html5-qrcode';
import {
  AlertCircle,
  Camera,
  CameraOff,
  CheckCircle2,
  ExternalLink,
  Loader2,
  QrCode,
  Search,
  Sparkles,
  UserCheck,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import { AdminLayout } from '../../components/admin/AdminLayout.tsx';
import { EmptyState } from '../../components/common/EmptyState.tsx';
import { formatDateTime, formatFoodLabel } from '../../lib/utils.ts';
import {
  fetchCheckInList,
  getCachedCheckInList,
  manualCheckInStudent,
  scanCheckInCode,
} from '../../services/adminService.ts';
import type { RegistrationRecord } from '../../types/database.types.ts';

const SCANNER_ELEMENT_ID = 'ignition-qr-reader';
const ZOOM_PRESETS = [1, 1.5, 2, 3] as const;
const AUTO_ZOOM_STEPS = [1, 1.5, 2.2] as const;

type ExtendedMediaCapabilities = MediaTrackCapabilities & {
  zoom?: {
    min: number;
    max: number;
    step?: number;
  };
};

interface BarcodeDetectorHit {
  boundingBox?: {
    width?: number;
    height?: number;
  };
}

interface BarcodeDetectorLike {
  detect: (source: HTMLVideoElement) => Promise<BarcodeDetectorHit[]>;
}

function extractCameraErrorMessage(err: unknown): string {
  const raw =
    typeof err === 'string'
      ? err
      : err instanceof Error
        ? err.message
        : 'Unable to access device camera.';
  const lower = raw.toLowerCase();

  if (
    lower.includes('notallowed') ||
    lower.includes('permission denied') ||
    lower.includes('permission dismissed') ||
    lower.includes('permissions policy') ||
    lower.includes('not allowed')
  ) {
    return 'Camera access was blocked by this browser or embedded preview. Allow camera permissions or click Open in New Tab below.';
  }
  if (lower.includes('notfound') || lower.includes('requested device not found')) {
    return 'No camera hardware was detected on this device. Use student name search on the right.';
  }
  if (lower.includes('notreadable') || lower.includes('trackstarterror')) {
    return 'Your camera is currently being used by another app or tab. Close other camera apps and try again.';
  }
  if (lower.includes('secure') || lower.includes('https')) {
    return 'Camera scanning requires an HTTPS connection.';
  }
  return raw;
}

function parseClientScanLookup(rawInput: string): {
  id?: string;
  pass_number?: string;
} {
  const raw = rawInput.trim();
  if (!raw) return {};

  let tokenCandidate = raw;
  let regCandidate = '';

  if (raw.startsWith('{') && raw.endsWith('}')) {
    try {
      const parsedJson = JSON.parse(raw) as {
        token?: string;
        pass_number?: string;
        reg?: string;
        id?: string;
      };
      if (parsedJson.reg || parsedJson.pass_number) {
        regCandidate = String(parsedJson.reg || parsedJson.pass_number).trim();
      }
      if (parsedJson.token) {
        tokenCandidate = String(parsedJson.token).trim();
      } else if (parsedJson.id) {
        tokenCandidate = String(parsedJson.id).trim();
      }
    } catch {
      // fall through
    }
  }

  const queryIdx = raw.indexOf('?');
  if (queryIdx !== -1) {
    const qs = raw.slice(queryIdx + 1).split('#')[0];
    const params = new URLSearchParams(qs);
    const t = params.get('token')?.trim();
    const r = params.get('reg')?.trim() || params.get('pass_number')?.trim();
    const idParam = params.get('id')?.trim();
    if (t) tokenCandidate = t;
    if (r) regCandidate = r;
    if (!t && !r && idParam) tokenCandidate = idParam;
  }

  if (tokenCandidate.startsWith('adm.')) {
    try {
      const parts = tokenCandidate.split('.');
      if (parts.length >= 2 && parts[1]) {
        const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
        const decoded = atob(b64);
        const sepIdx = decoded.indexOf(':');
        if (sepIdx > 0) {
          const decodedId = decoded.slice(0, sepIdx).trim();
          const decodedPass = decoded.slice(sepIdx + 1).trim().toUpperCase();
          if (/^(IGNITION26-|IGN26-ME-)\d+$/i.test(decodedPass)) {
            return { id: decodedId, pass_number: decodedPass };
          }
        }
      }
    } catch {
      // fall through
    }
  }

  if (regCandidate && /^(IGNITION26-|IGN26-ME-)\d+$/i.test(regCandidate)) {
    return { pass_number: regCandidate.toUpperCase() };
  }

  const passMatch =
    tokenCandidate.match(/\b(IGNITION26-|IGN26-ME-)\d+\b/i) ||
    raw.match(/\b(IGNITION26-|IGN26-ME-)\d+\b/i);
  if (passMatch?.[0]) {
    return { pass_number: passMatch[0].toUpperCase() };
  }

  if (
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      tokenCandidate
    )
  ) {
    return { id: tokenCandidate };
  }

  return {};
}

function triggerHaptic(pattern: number | number[]) {
  try {
    if (
      typeof navigator !== 'undefined' &&
      typeof navigator.vibrate === 'function'
    ) {
      navigator.vibrate(pattern);
    }
  } catch {
    // ignore unsupported vibration APIs
  }
}

export function Scanner() {
  const initialCached = getCachedCheckInList();
  const [checkedInList, setCheckedInList] = useState<RegistrationRecord[]>(
    initialCached?.checked_in_list ?? []
  );
  const [allStudents, setAllStudents] = useState<RegistrationRecord[]>(
    initialCached?.all_students ?? []
  );
  const [checkedInCount, setCheckedInCount] = useState(
    initialCached?.checked_in_count ?? 0
  );
  const [totalCount, setTotalCount] = useState(initialCached?.total_count ?? 0);
  const [listLoading, setListLoading] = useState(!initialCached);

  const [cameraActive, setCameraActive] = useState(false);
  const [cameraStarting, setCameraStarting] = useState(false);
  const [cameraError, setCameraError] = useState<string | null>(null);

  const [zoomLevel, setZoomLevel] = useState(1);
  const [autoZoomEnabled, setAutoZoomEnabled] = useState(true);
  const [maxZoomSupported, setMaxZoomSupported] = useState(3);

  const [studentQuery, setStudentQuery] = useState('');
  const [checkinFilter, setCheckinFilter] = useState('');

  const [processingId, setProcessingId] = useState<string | null>(null);
  const [scanToast, setScanToast] = useState<{
    id: number;
    type: 'success' | 'info' | 'error';
    message: string;
    detail?: string;
  } | null>(null);

  const scannerRef = useRef<Html5Qrcode | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const videoTrackRef = useRef<MediaStreamTrack | null>(null);
  const hwZoomRangeRef = useRef<{ min: number; max: number } | null>(null);
  const zoomLevelRef = useRef(1);
  zoomLevelRef.current = zoomLevel;
  const lastDecodedAtRef = useRef<number>(Date.now());
  const toastTimerRef = useRef<number | null>(null);

  const allStudentsRef = useRef<RegistrationRecord[]>(allStudents);
  allStudentsRef.current = allStudents;

  const recentScansRef = useRef<Map<string, number>>(new Map());
  const pollInFlightRef = useRef(false);

  const joinedPercentage = useMemo(() => {
    if (totalCount <= 0) return '0';
    return ((checkedInCount / totalCount) * 100)
      .toFixed(1)
      .replace(/\.0$/, '');
  }, [checkedInCount, totalCount]);

  const showContainerToast = useCallback(
    (toast: {
      type: 'success' | 'info' | 'error';
      message: string;
      detail?: string;
    }) => {
      if (toastTimerRef.current) {
        window.clearTimeout(toastTimerRef.current);
      }
      const nextId = Date.now();
      setScanToast({ id: nextId, ...toast });
      toastTimerRef.current = window.setTimeout(() => {
        setScanToast((prev) => (prev?.id === nextId ? null : prev));
      }, 3600);
    },
    []
  );

  useEffect(() => {
    return () => {
      if (toastTimerRef.current) {
        window.clearTimeout(toastTimerRef.current);
      }
    };
  }, []);

  const loadCheckInList = useCallback(async (silent = false) => {
    if (silent && pollInFlightRef.current) return;
    pollInFlightRef.current = true;
    if (!silent && !getCachedCheckInList()) setListLoading(true);
    try {
      const res = await fetchCheckInList();
      if (!res || typeof res !== 'object') return;
      const nextCheckedIn = Array.isArray(res.checked_in_list)
        ? res.checked_in_list
        : [];
      const nextAll = Array.isArray(res.all_students) ? res.all_students : [];
      const nextCheckedCount =
        typeof res.checked_in_count === 'number' ? res.checked_in_count : 0;
      const nextTotalCount =
        typeof res.total_count === 'number' ? res.total_count : 0;

      setCheckedInList((prev) =>
        JSON.stringify(prev) === JSON.stringify(nextCheckedIn)
          ? prev
          : nextCheckedIn
      );
      setAllStudents((prev) =>
        JSON.stringify(prev) === JSON.stringify(nextAll) ? prev : nextAll
      );
      setCheckedInCount((prev) =>
        prev === nextCheckedCount ? prev : nextCheckedCount
      );
      setTotalCount((prev) => (prev === nextTotalCount ? prev : nextTotalCount));
    } catch (err) {
      if (!silent && !getCachedCheckInList()) {
        showContainerToast({
          type: 'error',
          message:
            err instanceof Error
              ? err.message
              : 'Unable to sync check-in records.',
        });
      }
    } finally {
      pollInFlightRef.current = false;
      if (!silent) setListLoading(false);
    }
  }, [showContainerToast]);

  useEffect(() => {
    void loadCheckInList(Boolean(getCachedCheckInList()));
  }, [loadCheckInList]);

  useEffect(() => {
    const intervalId = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        void loadCheckInList(true);
      }
    }, 1000);
    return () => window.clearInterval(intervalId);
  }, [loadCheckInList]);

  const applyCameraZoom = useCallback(async (requestedZoom: number) => {
    const videoEl = document.querySelector(
      `#${SCANNER_ELEMENT_ID} video`
    ) as HTMLVideoElement | null;

    if (!videoTrackRef.current && videoEl?.srcObject) {
      const stream = videoEl.srcObject as MediaStream;
      const track = stream.getVideoTracks?.()[0] ?? null;
      if (track) {
        videoTrackRef.current = track;
        const caps =
          typeof track.getCapabilities === 'function'
            ? (track.getCapabilities() as ExtendedMediaCapabilities)
            : null;
        if (
          caps?.zoom &&
          typeof caps.zoom.min === 'number' &&
          typeof caps.zoom.max === 'number' &&
          caps.zoom.max > caps.zoom.min
        ) {
          const cappedMax = Math.min(4, Math.max(caps.zoom.max, 1.5));
          hwZoomRangeRef.current = { min: caps.zoom.min, max: cappedMax };
          setMaxZoomSupported(Number(cappedMax.toFixed(1)));
        }
      }
    }

    const hwRange = hwZoomRangeRef.current;
    const minZ = hwRange ? hwRange.min : 1;
    const maxZ = hwRange ? hwRange.max : 3;
    const clamped = Number(
      Math.min(maxZ, Math.max(minZ, requestedZoom)).toFixed(2)
    );
    setZoomLevel(clamped);

    let appliedHardware = false;
    if (videoTrackRef.current && hwRange) {
      try {
        await videoTrackRef.current.applyConstraints({
          advanced: [{ zoom: clamped } as MediaTrackConstraintSet],
        });
        appliedHardware = true;
      } catch {
        appliedHardware = false;
      }
    }

    if (videoEl) {
      videoEl.style.transform = appliedHardware ? '' : `scale(${clamped})`;
    }
  }, []);

  const stopCamera = useCallback(async () => {
    const instance = scannerRef.current;
    scannerRef.current = null;
    videoTrackRef.current = null;
    hwZoomRangeRef.current = null;
    setCameraActive(false);
    setZoomLevel(1);
    setMaxZoomSupported(3);
    if (!instance) return;
    try {
      await instance.stop();
    } catch {
      // ignore if already stopped
    }
    try {
      instance.clear();
    } catch {
      // ignore cleanup errors
    }
  }, []);

  useEffect(() => {
    return () => {
      void stopCamera();
    };
  }, [stopCamera]);

  const unlockAudio = useCallback(() => {
    try {
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext })
          .webkitAudioContext;
      if (!AudioCtx) return;
      if (!audioCtxRef.current || audioCtxRef.current.state === 'closed') {
        audioCtxRef.current = new AudioCtx();
      }
      if (audioCtxRef.current.state === 'suspended') {
        void audioCtxRef.current.resume();
      }
    } catch {
      // ignore audio unlock errors
    }
  }, []);

  const getAudioCtx = useCallback((): AudioContext | null => {
    try {
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext })
          .webkitAudioContext;
      if (!AudioCtx) return null;
      if (!audioCtxRef.current || audioCtxRef.current.state === 'closed') {
        audioCtxRef.current = new AudioCtx();
      }
      const ctx = audioCtxRef.current;
      if (ctx.state === 'suspended') {
        void ctx.resume();
      }
      return ctx;
    } catch {
      return null;
    }
  }, []);

  // Sound 1: Bright ascending double-chime + crisp vibration for NEW "Event Joined"
  const playEventJoinedFeedback = useCallback(() => {
    triggerHaptic([90, 50, 140]);
    const ctx = getAudioCtx();
    if (!ctx) return;
    try {
      const now = ctx.currentTime;

      const osc1 = ctx.createOscillator();
      const gain1 = ctx.createGain();
      osc1.type = 'sine';
      osc1.frequency.setValueAtTime(987.77, now); // B5
      gain1.gain.setValueAtTime(0.001, now);
      gain1.gain.exponentialRampToValueAtTime(0.24, now + 0.015);
      gain1.gain.exponentialRampToValueAtTime(0.001, now + 0.1);
      osc1.connect(gain1);
      gain1.connect(ctx.destination);
      osc1.start(now);
      osc1.stop(now + 0.11);

      const osc2 = ctx.createOscillator();
      const gain2 = ctx.createGain();
      osc2.type = 'sine';
      osc2.frequency.setValueAtTime(1318.51, now + 0.1); // E6
      gain2.gain.setValueAtTime(0.001, now + 0.1);
      gain2.gain.exponentialRampToValueAtTime(0.28, now + 0.115);
      gain2.gain.exponentialRampToValueAtTime(0.001, now + 0.27);
      osc2.connect(gain2);
      gain2.connect(ctx.destination);
      osc2.start(now + 0.1);
      osc2.stop(now + 0.28);
    } catch {
      // ignore audio errors
    }
  }, [getAudioCtx]);

  // Sound 2: Distinct double alert tone + long double-buzz for "Already Event Joined"
  const playAlreadyJoinedFeedback = useCallback(() => {
    triggerHaptic([190, 75, 190]);
    const ctx = getAudioCtx();
    if (!ctx) return;
    try {
      const now = ctx.currentTime;

      const osc1 = ctx.createOscillator();
      const gain1 = ctx.createGain();
      osc1.type = 'triangle';
      osc1.frequency.setValueAtTime(480, now);
      gain1.gain.setValueAtTime(0.001, now);
      gain1.gain.exponentialRampToValueAtTime(0.24, now + 0.012);
      gain1.gain.exponentialRampToValueAtTime(0.001, now + 0.11);
      osc1.connect(gain1);
      gain1.connect(ctx.destination);
      osc1.start(now);
      osc1.stop(now + 0.12);

      const osc2 = ctx.createOscillator();
      const gain2 = ctx.createGain();
      osc2.type = 'triangle';
      osc2.frequency.setValueAtTime(340, now + 0.15);
      gain2.gain.setValueAtTime(0.001, now + 0.15);
      gain2.gain.exponentialRampToValueAtTime(0.26, now + 0.165);
      gain2.gain.exponentialRampToValueAtTime(0.001, now + 0.32);
      osc2.connect(gain2);
      gain2.connect(ctx.destination);
      osc2.start(now + 0.15);
      osc2.stop(now + 0.33);
    } catch {
      // ignore audio errors
    }
  }, [getAudioCtx]);

  // Sound 3: Error buzz + single long vibration
  const playErrorFeedback = useCallback(() => {
    triggerHaptic(260);
    const ctx = getAudioCtx();
    if (!ctx) return;
    try {
      const now = ctx.currentTime;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sawtooth';
      osc.frequency.setValueAtTime(220, now);
      gain.gain.setValueAtTime(0.001, now);
      gain.gain.exponentialRampToValueAtTime(0.16, now + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.22);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now);
      osc.stop(now + 0.24);
    } catch {
      // ignore audio errors
    }
  }, [getAudioCtx]);

  const applyCheckInResult = useCallback(
    (
      record: RegistrationRecord,
      newlyCheckedIn: boolean,
      alreadyCheckedIn: boolean,
      playFeedback = true
    ) => {
      if (playFeedback) {
        if (newlyCheckedIn) {
          playEventJoinedFeedback();
        } else if (alreadyCheckedIn) {
          playAlreadyJoinedFeedback();
        }
      }

      setAllStudents((prev) =>
        prev.map((item) => (item.id === record.id ? record : item))
      );

      setCheckedInList((prev) => {
        const exists = prev.some((item) => item.id === record.id);
        const next = exists
          ? prev.map((item) => (item.id === record.id ? record : item))
          : [record, ...prev];
        setCheckedInCount(next.length);
        return next;
      });

      const detailText = `${record.pass_number} · ${formatFoodLabel(
        record.food_preference
      )} · ${record.selected_talents.join(', ')}`;

      if (newlyCheckedIn) {
        showContainerToast({
          type: 'success',
          message: `${record.student_name} — Events Joined!`,
          detail: detailText,
        });
      } else if (alreadyCheckedIn) {
        showContainerToast({
          type: 'info',
          message: `${record.student_name} — Already Event Joined`,
          detail: detailText,
        });
      } else {
        showContainerToast({
          type: 'info',
          message: `Found ${record.student_name}`,
          detail: detailText,
        });
      }
    },
    [
      playAlreadyJoinedFeedback,
      playEventJoinedFeedback,
      showContainerToast,
    ]
  );

  const handleScannedString = useCallback(
    (rawCode: string) => {
      const code = rawCode.trim();
      if (!code) return;

      const now = Date.now();
      const lastAt = recentScansRef.current.get(code) ?? 0;
      if (now - lastAt < 1800) {
        return;
      }
      recentScansRef.current.set(code, now);
      lastDecodedAtRef.current = now;

      // Reset zoom smoothly back to 1x after a successful scan if Auto Zoom is enabled
      if (autoZoomEnabled && zoomLevelRef.current > 1.05) {
        window.setTimeout(() => {
          if (Date.now() - lastDecodedAtRef.current >= 850) {
            void applyCameraZoom(1);
          }
        }, 900);
      }

      const lookup = parseClientScanLookup(code);
      const localMatch = allStudentsRef.current.find((s) => {
        if (
          lookup.pass_number &&
          s.pass_number.toUpperCase() === lookup.pass_number
        ) {
          return true;
        }
        if (
          lookup.id &&
          (s.id === lookup.id ||
            s.pass_number.toUpperCase() === lookup.id.toUpperCase())
        ) {
          return true;
        }
        return false;
      });

      if (localMatch) {
        const wasCheckedIn = Boolean(localMatch.checked_in);
        const optimisticRecord: RegistrationRecord = wasCheckedIn
          ? localMatch
          : {
              ...localMatch,
              checked_in: true,
              checkin_time: new Date().toISOString(),
            };
        applyCheckInResult(optimisticRecord, !wasCheckedIn, wasCheckedIn, true);
      } else {
        showContainerToast({
          type: 'info',
          message: 'Pass scanned — verifying status...',
        });
      }

      void scanCheckInCode(code, true)
        .then((res) => {
          if (!res?.record) return;
          const serverStatusDiffers =
            !localMatch ||
            Boolean(localMatch.checked_in) !== Boolean(res.already_checked_in);
          applyCheckInResult(
            res.record,
            Boolean(res.newly_checked_in),
            Boolean(res.already_checked_in),
            serverStatusDiffers
          );
        })
        .catch((err) => {
          if (localMatch && !localMatch.checked_in) {
            setAllStudents((prev) =>
              prev.map((item) => (item.id === localMatch.id ? localMatch : item))
            );
            setCheckedInList((prev) => {
              const next = prev.filter((item) => item.id !== localMatch.id);
              setCheckedInCount(next.length);
              return next;
            });
          }
          playErrorFeedback();
          showContainerToast({
            type: 'error',
            message:
              err instanceof Error
                ? err.message
                : 'No matching student pass found for this code.',
          });
        });
    },
    [
      applyCameraZoom,
      applyCheckInResult,
      autoZoomEnabled,
      playErrorFeedback,
      showContainerToast,
    ]
  );

  // Smart Auto Zoom while camera is active
  useEffect(() => {
    if (!cameraActive || !autoZoomEnabled) return;

    let detector: BarcodeDetectorLike | null = null;
    try {
      const BD = (
        window as unknown as {
          BarcodeDetector?: new (opts?: { formats?: string[] }) => BarcodeDetectorLike;
        }
      ).BarcodeDetector;
      if (BD) {
        detector = new BD({ formats: ['qr_code'] });
      }
    } catch {
      detector = null;
    }

    let stepIdx = 0;
    const timer = window.setInterval(() => {
      const elapsedSinceScan = Date.now() - lastDecodedAtRef.current;
      if (elapsedSinceScan < 1400) return;

      const videoEl = document.querySelector(
        `#${SCANNER_ELEMENT_ID} video`
      ) as HTMLVideoElement | null;

      if (detector && videoEl && videoEl.readyState >= 2 && videoEl.videoWidth > 0) {
        void detector
          .detect(videoEl)
          .then((hits) => {
            if (!hits || hits.length === 0) {
              if (elapsedSinceScan > 2200) {
                stepIdx = (stepIdx + 1) % AUTO_ZOOM_STEPS.length;
                void applyCameraZoom(AUTO_ZOOM_STEPS[stepIdx]);
              }
              return;
            }
            const boxWidth = hits[0]?.boundingBox?.width ?? 0;
            const ratio = boxWidth / videoEl.videoWidth;
            if (ratio > 0 && ratio < 0.24 && zoomLevelRef.current < 2.2) {
              void applyCameraZoom(zoomLevelRef.current + 0.5);
            }
          })
          .catch(() => {
            if (elapsedSinceScan > 2200) {
              stepIdx = (stepIdx + 1) % AUTO_ZOOM_STEPS.length;
              void applyCameraZoom(AUTO_ZOOM_STEPS[stepIdx]);
            }
          });
      } else if (elapsedSinceScan > 2200) {
        stepIdx = (stepIdx + 1) % AUTO_ZOOM_STEPS.length;
        void applyCameraZoom(AUTO_ZOOM_STEPS[stepIdx]);
      }
    }, 1500);

    return () => window.clearInterval(timer);
  }, [applyCameraZoom, autoZoomEnabled, cameraActive]);

  const startCamera = useCallback(async () => {
    unlockAudio();
    setCameraError(null);
    setCameraStarting(true);

    try {
      if (
        typeof navigator === 'undefined' ||
        !navigator.mediaDevices ||
        typeof navigator.mediaDevices.getUserMedia !== 'function'
      ) {
        throw new Error(
          'Live camera API is unavailable in this browser context. Open this page in a new HTTPS tab.'
        );
      }

      await stopCamera();

      const scanner = new Html5Qrcode(SCANNER_ELEMENT_ID, {
        formatsToSupport: [Html5QrcodeSupportedFormats.QR_CODE],
        experimentalFeatures: {
          useBarCodeDetectorIfSupported: true,
        },
        verbose: false,
      });
      scannerRef.current = scanner;

      const squareQrBox = (viewfinderWidth: number, viewfinderHeight: number) => {
        const edge = Math.max(
          180,
          Math.floor(Math.min(viewfinderWidth, viewfinderHeight) * 0.72)
        );
        return { width: edge, height: edge };
      };

      const squareHdConfig = {
        fps: 20,
        aspectRatio: 1.0,
        disableFlip: false,
        qrbox: squareQrBox,
        videoConstraints: {
          facingMode: { ideal: 'environment' },
          aspectRatio: { ideal: 1 },
          width: { ideal: 1080 },
          height: { ideal: 1080 },
        },
      };

      const hdConfig = {
        fps: 20,
        aspectRatio: 1.0,
        disableFlip: false,
        qrbox: squareQrBox,
        videoConstraints: {
          facingMode: { ideal: 'environment' },
          width: { ideal: 1280 },
          height: { ideal: 720 },
        },
      };

      const fallbackConfig = {
        fps: 20,
        disableFlip: false,
        qrbox: squareQrBox,
      };

      const attempts: Array<{
        target: string | { facingMode: string };
        config: typeof squareHdConfig | typeof hdConfig | typeof fallbackConfig;
      }> = [
        { target: { facingMode: 'environment' }, config: squareHdConfig },
        { target: { facingMode: 'environment' }, config: hdConfig },
        { target: { facingMode: 'environment' }, config: fallbackConfig },
        { target: { facingMode: 'user' }, config: fallbackConfig },
      ];

      let started = false;
      let lastErr: unknown = null;
      for (const attempt of attempts) {
        try {
          await scanner.start(
            attempt.target,
            attempt.config,
            (decodedText) => {
              handleScannedString(decodedText);
            },
            () => {
              // ignore per-frame decode misses
            }
          );
          started = true;
          break;
        } catch (attemptErr) {
          lastErr = attemptErr;
          const msg =
            attemptErr instanceof Error
              ? attemptErr.message.toLowerCase()
              : String(attemptErr).toLowerCase();
          if (
            msg.includes('notallowed') ||
            msg.includes('permission') ||
            msg.includes('denied')
          ) {
            break;
          }
        }
      }

      if (!started) {
        try {
          const deviceList = await Html5Qrcode.getCameras();
          const preferred =
            deviceList.find((c) => /back|rear|environment/i.test(c.label || '')) ||
            deviceList[0];
          if (preferred) {
            await scanner.start(
              preferred.id,
              fallbackConfig,
              (decodedText) => {
                handleScannedString(decodedText);
              },
              () => {}
            );
            started = true;
          }
        } catch (enumErr) {
          lastErr = lastErr || enumErr;
        }
      }

      if (!started) {
        throw lastErr || new Error('Unable to start any available camera.');
      }

      lastDecodedAtRef.current = Date.now();
      setCameraActive(true);
      window.setTimeout(() => {
        void applyCameraZoom(1);
      }, 150);
    } catch (err) {
      await stopCamera();
      setCameraError(extractCameraErrorMessage(err));
    } finally {
      setCameraStarting(false);
    }
  }, [applyCameraZoom, handleScannedString, stopCamera, unlockAudio]);

  const handleManualZoomSelect = (targetZoom: number) => {
    unlockAudio();
    setAutoZoomEnabled(false);
    void applyCameraZoom(targetZoom);
  };

  const handleStepZoom = (delta: number) => {
    unlockAudio();
    setAutoZoomEnabled(false);
    void applyCameraZoom(zoomLevel + delta);
  };

  const handleToggleAutoZoom = () => {
    unlockAudio();
    setAutoZoomEnabled((prev) => {
      const next = !prev;
      if (next) {
        lastDecodedAtRef.current = Date.now();
      }
      return next;
    });
  };

  const handleManualCheckIn = async (student: RegistrationRecord) => {
    unlockAudio();
    setProcessingId(student.id);
    try {
      const res = await manualCheckInStudent(student.id);
      applyCheckInResult(
        res.record,
        res.newly_checked_in,
        res.already_checked_in,
        true
      );
    } catch (err) {
      playErrorFeedback();
      showContainerToast({
        type: 'error',
        message:
          err instanceof Error
            ? err.message
            : 'Unable to mark student as Events Joined.',
      });
    } finally {
      setProcessingId(null);
    }
  };

  const matchingStudents = useMemo(() => {
    const term = studentQuery.trim().toLowerCase();
    const list = term
      ? allStudents.filter(
          (s) =>
            s.student_name.toLowerCase().includes(term) ||
            s.pass_number.toLowerCase().includes(term)
        )
      : allStudents;
    return list.slice(0, 12);
  }, [allStudents, studentQuery]);

  const filteredCheckInList = useMemo(() => {
    const term = checkinFilter.trim().toLowerCase();
    if (!term) return checkedInList;
    return checkedInList.filter(
      (s) =>
        s.student_name.toLowerCase().includes(term) ||
        s.pass_number.toLowerCase().includes(term)
    );
  }, [checkedInList, checkinFilter]);

  return (
    <AdminLayout pageTitle="Check-In Scanner">
      <div className="space-y-6">
        {/* Compact Summary Header */}
        <div className="flex flex-wrap items-center justify-between gap-4 rounded-2xl border-2 border-[#1b1b1b] bg-[#fffaf0] p-4 shadow-[4px_4px_0_0_#1b1b1b]">
          <div>
            <h2 className="font-heading text-lg font-extrabold text-[#5a0f14]">
              QR Code Event Check-In
            </h2>
            <p className="text-xs text-[#4a4642]">
              Scan student QR codes to automatically mark{' '}
              <strong className="text-[#3e9b47]">Events Joined</strong>.
            </p>
          </div>

          <div className="flex items-center gap-3">
            <div className="rounded-xl border-2 border-[#1b1b1b] bg-white px-4 py-2 text-center">
              <p className="text-[10px] font-bold tracking-wider uppercase text-[#4a4642]">
                Events Joined
              </p>
              <p className="font-mono-tabular text-lg font-extrabold text-[#3e9b47]">
                {checkedInCount} / {totalCount}
              </p>
            </div>

            <div className="rounded-xl border-2 border-[#1b1b1b] bg-[#ffe066]/45 px-4 py-2 text-center">
              <p className="text-[10px] font-bold tracking-wider uppercase text-[#4a4642]">
                Percentage Joined
              </p>
              <p className="font-mono-tabular text-lg font-extrabold text-[#8e1b1b]">
                {joinedPercentage}%
              </p>
            </div>
          </div>
        </div>

        {/* Main 2-Column Check-In Workspace */}
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
          {/* Left: Embedded 1:1 Camera QR Scanner */}
          <div className="lg:col-span-6">
            <div className="mx-auto w-full max-w-[480px] rounded-2xl border-2 border-[#1b1b1b] bg-[#fffaf0] p-3.5 shadow-[4px_4px_0_0_#1b1b1b] sm:p-5 lg:max-w-none">
              {/* Strict 1:1 Square Viewport (both stopped and live scanning) */}
              <div className="relative aspect-square w-full overflow-hidden rounded-xl border-2 border-[#1b1b1b] bg-[#1b1b1b]">
                <div id={SCANNER_ELEMENT_ID} className="h-full w-full" />

                {/* Floating Toast Inside Scanner Container */}
                {scanToast && (
                  <div
                    role="status"
                    aria-live="polite"
                    className={`pointer-events-auto absolute top-2.5 right-2.5 left-2.5 z-30 flex items-start justify-between gap-2 rounded-xl border-2 border-[#1b1b1b] px-3 py-2.5 text-xs font-bold shadow-[3px_3px_0_0_#1b1b1b] backdrop-blur-xs transition-all ${
                      scanToast.type === 'success'
                        ? 'bg-[#3e9b47]/95 text-white'
                        : scanToast.type === 'error'
                          ? 'bg-[#c8221a]/95 text-white'
                          : 'bg-[#ffe066]/95 text-[#1b1b1b]'
                    }`}
                  >
                    <div className="flex min-w-0 items-start gap-2">
                      {scanToast.type === 'error' ? (
                        <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
                      ) : (
                        <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" />
                      )}
                      <div className="min-w-0">
                        <p className="truncate font-heading text-xs font-extrabold sm:text-sm">
                          {scanToast.message}
                        </p>
                        {scanToast.detail && (
                          <p className="mt-0.5 truncate text-[11px] font-semibold opacity-95">
                            {scanToast.detail}
                          </p>
                        )}
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => setScanToast(null)}
                      aria-label="Dismiss scan notification"
                      className="rounded p-0.5 opacity-80 hover:opacity-100 shrink-0"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </div>
                )}

                {!cameraActive && (
                  <div className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-4 bg-[#1b1b1b]/95 p-6 text-center">
                    <div className="flex h-14 w-14 items-center justify-center rounded-2xl border-2 border-[#e0a526] bg-[#5a0f14] text-[#ffe066]">
                      <QrCode className="h-7 w-7" />
                    </div>
                    <div>
                      <p className="font-heading text-sm font-extrabold text-[#fff4e2]">
                        QR Code Scanner
                      </p>
                      <p className="mt-1 text-xs text-[#fff4e2]/75">
                        Point camera at student QR code for instant check-in.
                      </p>
                    </div>
                    <button
                      type="button"
                      disabled={cameraStarting}
                      onClick={() => void startCamera()}
                      className="btn-craft-turmeric inline-flex items-center gap-2 rounded-xl px-5 py-2.5 text-xs font-extrabold uppercase disabled:opacity-50"
                    >
                      {cameraStarting ? (
                        <Loader2 className="h-4 w-4 animate-spin" />
                      ) : (
                        <Camera className="h-4 w-4" />
                      )}
                      <span>
                        {cameraStarting ? 'Starting Camera...' : 'Start Camera'}
                      </span>
                    </button>
                  </div>
                )}

                {cameraActive && (
                  <div className="absolute right-2.5 bottom-2.5 left-2.5 z-20 space-y-2">
                    {/* Zoom Controls Bar */}
                    <div className="flex flex-wrap items-center justify-between gap-1.5 rounded-xl border-2 border-[#1b1b1b] bg-[#1b1b1b]/85 px-2.5 py-1.5 backdrop-blur-xs">
                      <button
                        type="button"
                        onClick={handleToggleAutoZoom}
                        className={`inline-flex items-center gap-1 rounded-lg border px-2 py-1 text-[10px] font-extrabold tracking-wider uppercase transition-colors ${
                          autoZoomEnabled
                            ? 'border-[#ffe066] bg-[#e0a526] text-[#1b1b1b]'
                            : 'border-[#fff4e2]/30 bg-transparent text-[#fff4e2] hover:bg-[#fff4e2]/10'
                        }`}
                      >
                        <Sparkles className="h-3 w-3" />
                        <span>Auto</span>
                      </button>

                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          onClick={() => handleStepZoom(-0.5)}
                          disabled={zoomLevel <= 1}
                          aria-label="Zoom out"
                          className="rounded-lg border border-[#fff4e2]/25 bg-[#fffaf0]/10 p-1 text-[#fff4e2] hover:bg-[#fffaf0]/20 disabled:opacity-40"
                        >
                          <ZoomOut className="h-3.5 w-3.5" />
                        </button>

                        {ZOOM_PRESETS.filter((z) => z <= maxZoomSupported + 0.05).map(
                          (preset) => {
                            const active = Math.abs(zoomLevel - preset) < 0.2;
                            return (
                              <button
                                key={preset}
                                type="button"
                                onClick={() => handleManualZoomSelect(preset)}
                                className={`rounded-lg px-2 py-1 font-mono-tabular text-[11px] font-extrabold transition-colors ${
                                  active
                                    ? 'bg-[#ffe066] text-[#1b1b1b]'
                                    : 'bg-[#fffaf0]/10 text-[#fff4e2] hover:bg-[#fffaf0]/20'
                                }`}
                              >
                                {preset}×
                              </button>
                            );
                          }
                        )}

                        <button
                          type="button"
                          onClick={() => handleStepZoom(0.5)}
                          disabled={zoomLevel >= maxZoomSupported}
                          aria-label="Zoom in"
                          className="rounded-lg border border-[#fff4e2]/25 bg-[#fffaf0]/10 p-1 text-[#fff4e2] hover:bg-[#fffaf0]/20 disabled:opacity-40"
                        >
                          <ZoomIn className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    </div>

                    {/* Live Status + Stop Camera */}
                    <div className="flex items-center justify-between gap-2">
                      <span className="inline-flex items-center gap-1.5 rounded-lg border border-[#1b1b1b] bg-[#3e9b47]/95 px-2.5 py-1 text-[11px] font-extrabold text-white">
                        <span className="h-2 w-2 rounded-full bg-[#ffe066]" />
                        <span>
                          Live · {zoomLevel.toFixed(1).replace(/\.0$/, '')}×
                        </span>
                      </span>

                      <button
                        type="button"
                        onClick={() => void stopCamera()}
                        className="btn-craft-secondary inline-flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-[11px] font-bold text-[#c8221a]"
                      >
                        <CameraOff className="h-3.5 w-3.5" />
                        <span>Stop Camera</span>
                      </button>
                    </div>
                  </div>
                )}
              </div>

              {cameraError && (
                <div className="mt-3 space-y-2.5 rounded-xl border-2 border-[#c8221a] bg-white p-3 text-xs text-[#c8221a]">
                  <p className="font-bold">{cameraError}</p>
                  {typeof window !== 'undefined' && (
                    <div className="flex flex-wrap items-center gap-2">
                      <a
                        href={window.location.href}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="btn-craft-turmeric inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-[11px] font-extrabold uppercase text-[#1b1b1b]"
                      >
                        <ExternalLink className="h-3.5 w-3.5" />
                        <span>Open in New Tab</span>
                      </a>
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>

          {/* Right: No QR Code? Select Student by Name */}
          <div className="lg:col-span-6">
            <div className="flex h-full flex-col rounded-2xl border-2 border-[#1b1b1b] bg-[#fffaf0] p-4 shadow-[4px_4px_0_0_#1b1b1b] sm:p-5">
              <h3 className="font-heading text-base font-extrabold text-[#5a0f14]">
                No QR Code? Select Student by Name
              </h3>
              <p className="mt-0.5 text-xs text-[#4a4642]">
                Search registered students by name or Registration ID to mark Events Joined.
              </p>

              <div className="relative mt-3">
                <Search className="pointer-events-none absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2 text-[#4a4642]" />
                <input
                  type="search"
                  value={studentQuery}
                  onChange={(e) => setStudentQuery(e.target.value)}
                  placeholder="Type student name or IGNITION26-..."
                  className="w-full rounded-xl border-2 border-[#1b1b1b] bg-white py-2.5 pr-3 pl-9 text-sm font-medium text-[#1b1b1b] placeholder:text-[#4a4642]/50 focus:outline-none"
                />
              </div>

              <div className="mt-3 max-h-[260px] flex-1 divide-y divide-[#1b1b1b]/15 overflow-y-auto rounded-xl border-2 border-[#1b1b1b] bg-white">
                {listLoading ? (
                  <div className="p-4 text-center text-xs text-[#4a4642]">
                    Loading registered students...
                  </div>
                ) : matchingStudents.length === 0 ? (
                  <div className="p-4 text-center text-xs text-[#4a4642]">
                    No students match &ldquo;{studentQuery}&rdquo;.
                  </div>
                ) : (
                  matchingStudents.map((s) => (
                    <div
                      key={s.id}
                      className="flex items-center justify-between gap-3 px-3.5 py-2.5 hover:bg-[#fff4e2]/70"
                    >
                      <div className="min-w-0 flex-1">
                        <p className="truncate text-sm font-bold text-[#5a0f14]">
                          {s.student_name}
                        </p>
                        <p className="font-mono-tabular text-[11px] text-[#4a4642]">
                          {s.pass_number} · {formatFoodLabel(s.food_preference)}
                        </p>
                      </div>

                      {s.checked_in ? (
                        <span className="inline-flex items-center gap-1 rounded-lg border-2 border-[#1b1b1b] bg-[#3e9b47] px-2.5 py-1 text-[11px] font-bold text-white shrink-0">
                          <CheckCircle2 className="h-3 w-3" />
                          <span>Joined</span>
                        </span>
                      ) : (
                        <button
                          type="button"
                          disabled={processingId === s.id}
                          onClick={() => void handleManualCheckIn(s)}
                          className="btn-craft-primary rounded-lg px-3 py-1.5 text-[11px] font-bold uppercase shrink-0 disabled:opacity-50"
                        >
                          {processingId === s.id ? 'Joining...' : 'Mark Joined'}
                        </button>
                      )}
                    </div>
                  ))
                )}
              </div>
            </div>
          </div>
        </div>

        {/* Checked-In Students List & Time */}
        <div className="overflow-hidden rounded-2xl border-2 border-[#1b1b1b] bg-[#fffaf0] shadow-[4px_4px_0_0_#1b1b1b]">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b-2 border-[#1b1b1b] bg-[#f6efe2] px-5 py-4">
            <div>
              <h3 className="font-heading text-base font-extrabold text-[#5a0f14]">
                Checked-In Students List &amp; Time ({checkedInList.length})
              </h3>
              <p className="mt-0.5 text-xs text-[#4a4642]">
                Real-time log of students marked as Events Joined
              </p>
            </div>

            <div className="relative w-full sm:w-64">
              <Search className="pointer-events-none absolute top-1/2 left-3 h-3.5 w-3.5 -translate-y-1/2 text-[#4a4642]" />
              <input
                type="search"
                value={checkinFilter}
                onChange={(e) => setCheckinFilter(e.target.value)}
                placeholder="Filter checked-in students..."
                className="w-full rounded-xl border-2 border-[#1b1b1b] bg-white py-2 pr-3 pl-8 text-xs font-medium text-[#1b1b1b] focus:outline-none"
              />
            </div>
          </div>

          {listLoading ? (
            <div className="p-8 text-center text-sm text-[#4a4642]">
              Loading checked-in students...
            </div>
          ) : filteredCheckInList.length === 0 ? (
            <div className="p-5">
              <EmptyState
                icon={<UserCheck className="h-6 w-6" />}
                title="No checked-in students yet"
                description="Scanned or manually checked-in students will appear here with their check-in timestamps."
              />
            </div>
          ) : (
            <div className="overflow-x-auto bg-white">
              <table className="w-full min-w-[760px] border-collapse text-left text-sm">
                <thead>
                  <tr className="border-b-2 border-[#1b1b1b] bg-[#f6efe2]/70 text-xs font-bold uppercase text-[#5a0f14]">
                    <th className="px-4 py-3">Registration ID</th>
                    <th className="px-4 py-3">Student Name</th>
                    <th className="px-4 py-3">Talents</th>
                    <th className="px-4 py-3">Food</th>
                    <th className="px-4 py-3">Check-In Time</th>
                    <th className="px-4 py-3">Checked In By</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#1b1b1b]/15">
                  {filteredCheckInList.map((r) => (
                    <tr key={r.id} className="hover:bg-[#fff4e2]/75">
                      <td className="px-4 py-3 font-mono-tabular text-xs font-bold text-[#8e1b1b]">
                        {r.pass_number}
                      </td>
                      <td className="px-4 py-3 font-bold text-[#5a0f14]">
                        {r.student_name}
                      </td>
                      <td className="max-w-[220px] truncate px-4 py-3 text-xs font-semibold text-[#4a4642]">
                        {r.selected_talents.join(' · ')}
                      </td>
                      <td className="px-4 py-3 text-xs font-bold">
                        <span
                          className={
                            r.food_preference === 'vegetarian'
                              ? 'text-[#3e9b47]'
                              : 'text-[#8e1b1b]'
                          }
                        >
                          {formatFoodLabel(r.food_preference)}
                        </span>
                      </td>
                      <td className="px-4 py-3 font-mono-tabular text-xs font-semibold text-[#1b1b1b]">
                        {r.checkin_time ? formatDateTime(r.checkin_time) : '-'}
                      </td>
                      <td className="px-4 py-3 text-xs text-[#4a4642]">
                        {r.checked_in_by || '-'}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>
    </AdminLayout>
  );
}
