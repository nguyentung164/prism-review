import React, { useEffect, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import {
  Camera,
  CheckCircle2,
  KeyRound,
  Laptop,
  Loader2,
  Server,
  Shield,
  Trash2,
  X
} from 'lucide-react';
import {
  defaultDeviceName,
  pairWithHost,
  parsePairingInput,
  type CompanionHostProfile
} from '../api/companionClient';
import {
  EASE_OUT_EXPO,
  SPRING_BOUNCY,
  SPRING_GENTLE,
  SPRING_SNAPPY,
  TAP_PRESS
} from './motion/PrismMotion';
import { triggerHaptic } from '../utils/haptics';

interface PairingViewProps {
  profiles: CompanionHostProfile[];
  initialHostUrl?: string;
  initialNonce?: string;
  initialCode?: string;
  onConsumeInitialQr?: () => void;
  onPaired: (profile: CompanionHostProfile) => void;
  onSelectProfile: (profile: CompanionHostProfile) => void;
  onRemoveProfile: (id: string) => void;
}

export const PairingView: React.FC<PairingViewProps> = ({
  profiles,
  initialHostUrl = '',
  initialNonce = '',
  initialCode = '',
  onConsumeInitialQr,
  onPaired,
  onSelectProfile,
  onRemoveProfile
}) => {
  const defaultOriginHost =
    typeof window !== 'undefined' &&
    window.location.protocol.startsWith('http') &&
    window.location.port !== '1421'
      ? `${window.location.protocol}//${window.location.host}`
      : '';

  const [hostUrl, setHostUrl] = useState(initialHostUrl || defaultOriginHost);
  const [nonce, setNonce] = useState(initialNonce);
  const [code, setCode] = useState(initialCode);
  const [deviceName, setDeviceName] = useState(() => defaultDeviceName());
  const [pairing, setPairing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [errorSeq, setErrorSeq] = useState(0);
  const [scannerOpen, setScannerOpen] = useState(false);
  const [scannerMsg, setScannerMsg] = useState<string | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const autoPairedRef = useRef(false);

  const submitPair = async (override?: { hostUrl: string; nonce: string; code: string }) => {
    const targetHost = override?.hostUrl ?? hostUrl;
    const targetNonce = override?.nonce ?? nonce;
    const targetCode = override?.code ?? code;

    if (!targetHost.trim() || !targetCode.trim()) {
      triggerHaptic('warning');
      setError('Hãy nhập địa chỉ máy chủ Desktop và mã PIN 6 số.');
      setErrorSeq((s) => s + 1);
      return;
    }

    setPairing(true);
    setError(null);
    try {
      const profile = await pairWithHost({
        hostUrl: targetHost,
        nonce: targetNonce,
        code: targetCode,
        deviceName
      });
      // Clean sensitive query params from browser address bar after pairing
      if (typeof window !== 'undefined' && window.location.search.includes('code=')) {
        window.history.replaceState({}, document.title, window.location.pathname);
      }
      onPaired(profile);
    } catch (err) {
      triggerHaptic('error');
      setError(err instanceof Error ? err.message : String(err));
      setErrorSeq((s) => s + 1);
    } finally {
      setPairing(false);
    }
  };

  // Auto-pair immediately when user scanned Desktop QR code into Safari/Chrome!
  useEffect(() => {
    if (autoPairedRef.current) return;
    if (initialHostUrl && initialCode) {
      autoPairedRef.current = true;
      onConsumeInitialQr?.();
      void submitPair({ hostUrl: initialHostUrl, nonce: initialNonce, code: initialCode });
    }
  }, [initialHostUrl, initialNonce, initialCode, onConsumeInitialQr]);

  // Universal Camera QR Scanner (works on iOS WKWebView, iOS Safari, iPadOS & Android via jsQR canvas decoding)
  useEffect(() => {
    if (!scannerOpen) return;
    let stream: MediaStream | null = null;
    let timerId = 0;
    let readyTimeoutId = 0;
    let active = true;
    let receivedFrame = false;

    const NO_CAMERA_MSG = 'Không phát hiện camera khả dụng — hãy nhập mã PIN 6 số bên dưới.';

    const stopMedia = () => {
      if (timerId) {
        window.clearTimeout(timerId);
        timerId = 0;
      }
      if (readyTimeoutId) {
        window.clearTimeout(readyTimeoutId);
        readyTimeoutId = 0;
      }
      if (stream) {
        for (const t of stream.getTracks()) t.stop();
        stream = null;
      }
    };

    const startCamera = async () => {
      try {
        if (!navigator.mediaDevices?.getUserMedia) {
          setScannerMsg(NO_CAMERA_MSG);
          return;
        }
        stream = await navigator.mediaDevices.getUserMedia({
          video: {
            facingMode: { ideal: 'environment' },
            width: { ideal: 1280 },
            height: { ideal: 720 }
          },
          audio: false
        });
        if (!active) {
          stopMedia();
          return;
        }

        const videoTracks = stream.getVideoTracks();
        if (videoTracks.length === 0 || videoTracks.every((t) => t.readyState === 'ended')) {
          stopMedia();
          setScannerMsg(NO_CAMERA_MSG);
          return;
        }

        if (videoRef.current) {
          videoRef.current.srcObject = stream;
          await videoRef.current.play();
        }

        const { default: jsQR } = await import('jsqr');
        if (!active) {
          stopMedia();
          return;
        }

        const canvas = document.createElement('canvas');
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        if (!ctx) {
          stopMedia();
          setScannerMsg('Không khởi tạo được bộ giải mã khung hình QR — hãy nhập mã PIN 6 số bên dưới.');
          return;
        }

        // Detect iOS Simulator / headless / virtual camera with black non-ready video track
        readyTimeoutId = window.setTimeout(() => {
          if (!active || receivedFrame) return;
          const video = videoRef.current;
          if (!video || video.readyState < 2 || video.videoWidth === 0 || video.videoHeight === 0) {
            active = false;
            stopMedia();
            setScannerMsg(NO_CAMERA_MSG);
          }
        }, 3000);

        const scanFrame = () => {
          if (!active) return;
          const video = videoRef.current;
          if (video && video.readyState >= 2 && video.videoWidth > 0 && video.videoHeight > 0) {
            receivedFrame = true;
            if (readyTimeoutId) {
              window.clearTimeout(readyTimeoutId);
              readyTimeoutId = 0;
            }
            try {
              const scale = Math.min(1, 640 / Math.max(video.videoWidth, video.videoHeight));
              const w = Math.max(1, Math.round(video.videoWidth * scale));
              const h = Math.max(1, Math.round(video.videoHeight * scale));
              if (canvas.width !== w || canvas.height !== h) {
                canvas.width = w;
                canvas.height = h;
              }
              ctx.drawImage(video, 0, 0, w, h);
              const imgData = ctx.getImageData(0, 0, w, h);
              const decoded = jsQR(imgData.data, w, h, { inversionAttempts: 'attemptBoth' });
              if (decoded?.data) {
                const parsed = parsePairingInput(decoded.data);
                if (parsed) {
                  active = false;
                  stopMedia();
                  try {
                    if (typeof navigator.vibrate === 'function') navigator.vibrate(15);
                  } catch {
                    // ignore
                  }
                  setHostUrl(parsed.hostUrl);
                  setNonce(parsed.nonce);
                  setCode(parsed.code);
                  setScannerOpen(false);
                  void submitPair(parsed);
                  return;
                }
              }
            } catch {
              // continue scanning next frame
            }
          }
          timerId = window.setTimeout(scanFrame, 120);
        };

        timerId = window.setTimeout(scanFrame, 180);
      } catch (err) {
        stopMedia();
        const errName = err instanceof DOMException ? err.name : '';
        if (errName === 'NotFoundError' || errName === 'DevicesNotFoundError') {
          setScannerMsg(NO_CAMERA_MSG);
        } else {
          setScannerMsg(
            err instanceof Error
              ? `Không mở được camera: ${err.message}`
              : NO_CAMERA_MSG
          );
        }
      }
    };

    void startCamera();

    return () => {
      active = false;
      stopMedia();
    };
  }, [scannerOpen]);

  return (
    <div className="safe-top-screen flex h-full w-full flex-col overflow-y-auto bg-[var(--bg-canvas)] px-4">
      <div className="mx-auto my-auto w-full max-w-md space-y-5">
        {/* Brand Header */}
        <motion.div
          initial={{ opacity: 0, y: 14 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.36, ease: EASE_OUT_EXPO }}
          className="text-center"
        >
          <motion.img
            src="/icon.png"
            alt="PrismReview"
            initial={{ scale: 0.78, opacity: 0 }}
            animate={{ scale: 1, opacity: 1 }}
            transition={SPRING_BOUNCY}
            className="prism-brand-float mx-auto mb-3 h-14 w-14 rounded-2xl shadow-lg shadow-violet-500/25"
          />
          <h1 className="text-xl font-bold tracking-tight text-[var(--text-primary)]">
            PrismReview Companion
          </h1>
          <p className="mt-1 text-xs leading-relaxed text-[var(--text-secondary)]">
            Ghép đôi với PrismReview trên máy Mac / Windows / Linux để xem Trình chiếu PR 60s, Sơ đồ Kiến trúc và duyệt lỗi ngay trên iPhone, iPad &amp; Android.
          </p>
        </motion.div>

        {/* Saved Hosts Quick Reconnect */}
        <AnimatePresence initial={false}>
          {profiles.length > 0 && (
            <motion.div
              initial={{ opacity: 0, y: 14 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, height: 0 }}
              transition={{ duration: 0.3, delay: 0.06, ease: EASE_OUT_EXPO }}
              className="space-y-2 rounded-2xl bg-[var(--bg-surface)] p-3.5 shadow-[var(--shadow-card)]"
            >
              <div className="text-[11px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                Máy chủ đã ghép đôi
              </div>
              <AnimatePresence initial={false}>
                {profiles.map((p) => {
                  const isRevoked = Boolean(p.revoked);
                  return (
                    <motion.div
                      key={p.id}
                      layout
                      initial={{ opacity: 0, y: 8 }}
                      animate={{ opacity: 1, y: 0 }}
                      exit={{ opacity: 0, x: -24, height: 0 }}
                      transition={SPRING_GENTLE}
                      className={`flex items-center justify-between gap-2 rounded-xl p-2.5 ${
                        isRevoked ? 'bg-rose-500/10' : 'bg-[var(--bg-surface-2)]/70'
                      }`}
                    >
                      <motion.button
                        type="button"
                        whileTap={{ scale: 0.985 }}
                        onClick={() => {
                          if (isRevoked) {
                            triggerHaptic('warning');
                            setHostUrl(p.hostUrl);
                            setNonce('');
                            setCode('');
                            setError(
                              `Phiên của ${p.hostName} đã bị thu hồi — hãy nhập mã PIN 6 số mới hoặc quét lại mã QR trên Desktop.`
                            );
                            setErrorSeq((s) => s + 1);
                            return;
                          }
                          onSelectProfile(p);
                        }}
                        className="flex min-w-0 flex-1 items-center gap-2.5 text-left"
                      >
                        <Laptop
                          className={`h-4 w-4 shrink-0 ${
                            isRevoked ? 'text-rose-400' : 'text-violet-400'
                          }`}
                        />
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="truncate text-xs font-semibold text-[var(--text-primary)]">
                              {p.hostName}
                            </span>
                            {isRevoked && (
                              <span className="shrink-0 rounded-md bg-rose-500/18 px-1.5 py-0.5 text-[10px] font-semibold text-rose-600 dark:text-rose-300">
                                Đã bị thu hồi — cần ghép đôi lại
                              </span>
                            )}
                          </div>
                          <div className="truncate font-mono text-[10.5px] text-[var(--text-muted)]">
                            {p.hostUrl}
                          </div>
                        </div>
                      </motion.button>
                      <motion.button
                        type="button"
                        whileTap={{ scale: 0.88 }}
                        onClick={() => {
                          triggerHaptic('light');
                          onRemoveProfile(p.id);
                        }}
                        aria-label="Xóa máy chủ"
                        className="rounded-lg p-2 text-[var(--text-muted)] hover:bg-rose-500/15 hover:text-rose-400"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </motion.button>
                    </motion.div>
                  );
                })}
              </AnimatePresence>
            </motion.div>
          )}
        </AnimatePresence>

        {/* Pairing Card */}
        <motion.div
          initial={{ opacity: 0, y: 18 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.36, delay: 0.1, ease: EASE_OUT_EXPO }}
          className="space-y-4 rounded-2xl bg-[var(--bg-surface)] p-4 shadow-[var(--shadow-card)]"
        >
          <AnimatePresence mode="wait">
            {error && (
              <motion.div
                key={`err-${errorSeq}`}
                initial={{ opacity: 0, y: -6, x: 0 }}
                animate={{ opacity: 1, y: 0, x: [0, -7, 7, -5, 4, 0] }}
                exit={{ opacity: 0, y: -6 }}
                transition={{ duration: 0.34, ease: EASE_OUT_EXPO }}
                className="rounded-xl bg-rose-500/14 px-3 py-2.5 text-xs text-rose-600 dark:text-rose-300"
              >
                {error}
              </motion.div>
            )}
          </AnimatePresence>

          <AnimatePresence mode="wait" initial={false}>
            {scannerOpen ? (
              <motion.div
                key="qr-scanner-open"
                initial={{ opacity: 0, scale: 0.96, y: -6 }}
                animate={{ opacity: 1, scale: 1, y: 0 }}
                exit={{ opacity: 0, scale: 0.96, y: -6 }}
                transition={SPRING_GENTLE}
                className="space-y-2"
              >
                <div className="relative overflow-hidden rounded-2xl bg-black">
                  <video ref={videoRef} playsInline muted className="h-60 w-full object-cover" />
                  {scannerMsg ? (
                    <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-black/85 px-5 text-center">
                      <Camera className="h-7 w-7 text-amber-400" />
                      <p className="text-xs font-medium leading-relaxed text-amber-200">
                        {scannerMsg}
                      </p>
                    </div>
                  ) : (
                    <>
                      {/* Subtle centered QR viewfinder frame + live laser sweep */}
                      <div
                        aria-hidden="true"
                        className="pointer-events-none absolute inset-0 flex items-center justify-center"
                      >
                        <div className="prism-qr-corners relative h-40 w-40">
                          <span className="absolute left-0 top-0 h-5 w-5 rounded-tl-lg bg-transparent shadow-[-3px_-3px_0_0_rgba(139,92,246,0.95)]" />
                          <span className="absolute right-0 top-0 h-5 w-5 rounded-tr-lg bg-transparent shadow-[3px_-3px_0_0_rgba(139,92,246,0.95)]" />
                          <span className="absolute bottom-0 left-0 h-5 w-5 rounded-bl-lg bg-transparent shadow-[-3px_3px_0_0_rgba(34,211,238,0.95)]" />
                          <span className="absolute bottom-0 right-0 h-5 w-5 rounded-br-lg bg-transparent shadow-[3px_3px_0_0_rgba(34,211,238,0.95)]" />
                          {/* Animated Violet-Cyan Laser Scan Line */}
                          <div className="prism-qr-laser absolute inset-x-2 top-0 h-0.5 rounded-full bg-gradient-to-r from-violet-400 via-cyan-300 to-violet-400 shadow-[0_0_12px_2px_rgba(34,211,238,0.65)]" />
                        </div>
                      </div>
                      <div className="pointer-events-none absolute inset-x-0 bottom-2.5 flex justify-center">
                        <span className="rounded-full bg-black/65 px-3 py-1 text-[11px] font-medium text-white/90 backdrop-blur-md">
                          Đưa mã QR trên Desktop vào khung hình…
                        </span>
                      </div>
                    </>
                  )}
                  <motion.button
                    type="button"
                    whileTap={{ scale: 0.9 }}
                    onClick={() => {
                      triggerHaptic('light');
                      setScannerOpen(false);
                    }}
                    aria-label="Đóng camera"
                    className="absolute right-2.5 top-2.5 z-10 rounded-full bg-black/65 p-1.5 text-white backdrop-blur-md"
                  >
                    <X className="h-4 w-4" />
                  </motion.button>
                </div>
              </motion.div>
            ) : (
              <motion.button
                key="qr-scanner-btn"
                type="button"
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                exit={{ opacity: 0 }}
                whileTap={TAP_PRESS}
                transition={SPRING_SNAPPY}
                onClick={() => {
                  triggerHaptic('selection');
                  setScannerMsg(null);
                  setScannerOpen(true);
                }}
                className="flex h-11 w-full items-center justify-center gap-2 rounded-xl bg-violet-500/14 text-xs font-semibold text-violet-700 transition-colors hover:bg-violet-500/20 dark:text-violet-300"
              >
                <Camera className="h-4 w-4" />
                <span>Quét mã QR từ PrismReview Desktop</span>
              </motion.button>
            )}
          </AnimatePresence>

          <div className="space-y-3">
            <div>
              <label className="mb-1 block text-[11px] font-medium text-[var(--text-secondary)]">
                Địa chỉ máy chủ (LAN hoặc Tailscale)
              </label>
              <div className="flex items-center gap-2 rounded-xl bg-[var(--bg-surface-2)] px-3 transition-shadow focus-within:ring-2 focus-within:ring-violet-500/35">
                <Server className="h-4 w-4 shrink-0 text-[var(--text-muted)]" />
                <input
                  type="url"
                  value={hostUrl}
                  onChange={(e) => {
                    const val = e.target.value;
                    const parsedQr = parsePairingInput(val);
                    if (parsedQr) {
                      setHostUrl(parsedQr.hostUrl);
                      setNonce(parsedQr.nonce);
                      setCode(parsedQr.code);
                    } else {
                      setHostUrl(val);
                      setNonce('');
                    }
                  }}
                  placeholder="http://192.168.1.10:47892"
                  className="h-11 w-full bg-transparent font-mono text-[16px] text-[var(--text-primary)] outline-none placeholder:text-[var(--text-muted)]"
                />
              </div>
            </div>

            <div className="grid grid-cols-2 gap-2.5">
              <div>
                <label className="mb-1 block text-[11px] font-medium text-[var(--text-secondary)]">
                  Mã PIN 6 số
                </label>
                <div className="flex items-center gap-2 rounded-xl bg-[var(--bg-surface-2)] px-3 transition-shadow focus-within:ring-2 focus-within:ring-violet-500/35">
                  <KeyRound className="h-4 w-4 shrink-0 text-[var(--text-muted)]" />
                  <input
                    type="text"
                    inputMode="numeric"
                    maxLength={8}
                    value={code}
                    onChange={(e) => {
                      setCode(e.target.value);
                      setNonce('');
                    }}
                    placeholder="123456"
                    className="h-11 w-full bg-transparent font-mono text-[16px] font-bold tracking-widest text-[var(--text-primary)] outline-none placeholder:font-normal placeholder:tracking-normal placeholder:text-[var(--text-muted)]"
                  />
                </div>
              </div>

              <div>
                <label className="mb-1 block text-[11px] font-medium text-[var(--text-secondary)]">
                  Tên thiết bị này
                </label>
                <input
                  type="text"
                  value={deviceName}
                  onChange={(e) => setDeviceName(e.target.value)}
                  placeholder="iPhone của tôi"
                  className="h-11 w-full rounded-xl bg-[var(--bg-surface-2)] px-3 text-[16px] text-[var(--text-primary)] outline-none transition-shadow focus:ring-2 focus:ring-violet-500/35"
                />
              </div>
            </div>

            <motion.button
              type="button"
              disabled={pairing}
              whileTap={TAP_PRESS}
              transition={SPRING_SNAPPY}
              onClick={() => void submitPair()}
              className="flex h-12 w-full items-center justify-center gap-2 rounded-xl bg-gradient-to-r from-violet-600 to-indigo-600 text-sm font-semibold text-white shadow-lg shadow-violet-600/25 transition-opacity disabled:opacity-60"
            >
              {pairing ? (
                <>
                  <Loader2 className="h-4 w-4 animate-spin" />
                  <span>Đang ghép đôi bảo mật…</span>
                </>
              ) : (
                <>
                  <CheckCircle2 className="h-4 w-4" />
                  <span>Kết nối &amp; Ghép đôi</span>
                </>
              )}
            </motion.button>
          </div>

          <div className="flex items-start gap-2 rounded-xl bg-[var(--bg-surface-2)]/60 p-2.5 text-[11px] leading-relaxed text-[var(--text-muted)]">
            <Shield className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-500" />
            <span>
              Mở <strong>Cài đặt → Ghép đôi Mobile (QR)</strong> trên PrismReview Desktop để bật cầu nối và lấy mã PIN. Mã nguồn dự án không bao giờ rời khỏi máy tính của bạn.
            </span>
          </div>
        </motion.div>
      </div>
    </div>
  );
};
