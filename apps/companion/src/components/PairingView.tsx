import React, { useEffect, useRef, useState } from 'react';
import {
  Camera,
  CheckCircle2,
  KeyRound,
  Laptop,
  Loader2,
  QrCode,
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

interface PairingViewProps {
  profiles: CompanionHostProfile[];
  initialHostUrl?: string;
  initialNonce?: string;
  initialCode?: string;
  onPaired: (profile: CompanionHostProfile) => void;
  onSelectProfile: (profile: CompanionHostProfile) => void;
  onRemoveProfile: (id: string) => void;
}

export const PairingView: React.FC<PairingViewProps> = ({
  profiles,
  initialHostUrl = '',
  initialNonce = '',
  initialCode = '',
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
  const [scannerOpen, setScannerOpen] = useState(false);
  const [scannerMsg, setScannerMsg] = useState<string | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const autoPairedRef = useRef(false);

  const submitPair = async (override?: { hostUrl: string; nonce: string; code: string }) => {
    const targetHost = override?.hostUrl ?? hostUrl;
    const targetNonce = override?.nonce ?? nonce;
    const targetCode = override?.code ?? code;

    if (!targetHost.trim() || !targetCode.trim()) {
      setError('Hãy nhập địa chỉ máy chủ Desktop và mã PIN 6 số.');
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
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setPairing(false);
    }
  };

  // Auto-pair immediately when user scanned Desktop QR code into Safari/Chrome!
  useEffect(() => {
    if (autoPairedRef.current) return;
    if (initialHostUrl && initialCode) {
      autoPairedRef.current = true;
      void submitPair({ hostUrl: initialHostUrl, nonce: initialNonce, code: initialCode });
    }
  }, [initialHostUrl, initialNonce, initialCode]);

  // Camera QR Scanner via BarcodeDetector API (supported on Android Chrome & modern WebViews)
  useEffect(() => {
    if (!scannerOpen) return;
    let stream: MediaStream | null = null;
    let rafId = 0;
    let active = true;

    const startCamera = async () => {
      try {
        if (!navigator.mediaDevices?.getUserMedia) {
          setScannerMsg('Trình duyệt này chưa cấp quyền Camera — hãy quét QR bằng app Camera hệ thống hoặc nhập PIN 6 số bên dưới.');
          return;
        }
        stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: 'environment' }
        });
        if (!active) return;
        if (videoRef.current) {
          videoRef.current.srcObject = stream;
          await videoRef.current.play();
        }

        const BarcodeDetectorCtor = (
          window as unknown as {
            BarcodeDetector?: new (opts: { formats: string[] }) => {
              detect: (source: HTMLVideoElement) => Promise<Array<{ rawValue: string }>>;
            };
          }
        ).BarcodeDetector;

        if (!BarcodeDetectorCtor) {
          setScannerMsg(
            'Camera đã bật nhưng iOS Safari không hỗ trợ BarcodeDetector trong trang web. Hãy quét trực tiếp bằng app Camera iPhone/iPad (tự mở và ghép đôi ngay) hoặc nhập mã PIN 6 số bên dưới.'
          );
          return;
        }

        const detector = new BarcodeDetectorCtor({ formats: ['qr_code'] });
        const scanFrame = async () => {
          if (!active || !videoRef.current) return;
          try {
            const barcodes = await detector.detect(videoRef.current);
            for (const b of barcodes) {
              const parsed = parsePairingInput(b.rawValue);
              if (parsed) {
                setHostUrl(parsed.hostUrl);
                setNonce(parsed.nonce);
                setCode(parsed.code);
                setScannerOpen(false);
                void submitPair(parsed);
                return;
              }
            }
          } catch {
            // continue scanning
          }
          rafId = window.requestAnimationFrame(() => void scanFrame());
        };
        rafId = window.requestAnimationFrame(() => void scanFrame());
      } catch (err) {
        setScannerMsg(
          err instanceof Error
            ? `Không mở được camera: ${err.message}`
            : 'Không mở được camera. Hãy nhập địa chỉ + PIN 6 số bên dưới.'
        );
      }
    };

    void startCamera();

    return () => {
      active = false;
      if (rafId) window.cancelAnimationFrame(rafId);
      if (stream) {
        for (const t of stream.getTracks()) t.stop();
      }
    };
  }, [scannerOpen]);

  return (
    <div className="safe-top safe-bottom flex min-h-full flex-col items-center justify-center bg-[var(--bg-canvas)] px-4 py-8">
      <div className="w-full max-w-md space-y-5">
        {/* Brand Header */}
        <div className="text-center">
          <div className="mx-auto mb-3 flex h-14 w-14 items-center justify-center rounded-2xl bg-gradient-to-br from-violet-500 via-indigo-500 to-cyan-400 shadow-lg shadow-violet-500/25">
            <QrCode className="h-7 w-7 text-white" />
          </div>
          <h1 className="text-xl font-bold tracking-tight text-[var(--text-primary)]">
            PrismReview Companion
          </h1>
          <p className="mt-1 text-xs leading-relaxed text-[var(--text-secondary)]">
            Ghép đôi với PrismReview trên máy Mac / Windows / Linux để xem Trình chiếu PR 60s, Sơ đồ Kiến trúc và duyệt lỗi ngay trên iPhone, iPad &amp; Android.
          </p>
        </div>

        {/* Saved Hosts Quick Reconnect */}
        {profiles.length > 0 && (
          <div className="space-y-2 rounded-2xl bg-[var(--bg-surface)] p-3.5 shadow-[var(--shadow-card)]">
            <div className="text-[11px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
              Máy chủ đã ghép đôi
            </div>
            {profiles.map((p) => (
              <div
                key={p.id}
                className="flex items-center justify-between gap-2 rounded-xl bg-[var(--bg-surface-2)]/70 p-2.5"
              >
                <button
                  type="button"
                  onClick={() => onSelectProfile(p)}
                  className="flex min-w-0 flex-1 items-center gap-2.5 text-left"
                >
                  <Laptop className="h-4 w-4 shrink-0 text-violet-400" />
                  <div className="min-w-0">
                    <div className="truncate text-xs font-semibold text-[var(--text-primary)]">
                      {p.hostName}
                    </div>
                    <div className="truncate font-mono text-[10.5px] text-[var(--text-muted)]">
                      {p.hostUrl}
                    </div>
                  </div>
                </button>
                <button
                  type="button"
                  onClick={() => onRemoveProfile(p.id)}
                  aria-label="Xóa máy chủ"
                  className="rounded-lg p-2 text-[var(--text-muted)] hover:bg-rose-500/15 hover:text-rose-400"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              </div>
            ))}
          </div>
        )}

        {/* Pairing Card */}
        <div className="space-y-4 rounded-2xl bg-[var(--bg-surface)] p-4 shadow-[var(--shadow-card)]">
          {error && (
            <div className="rounded-xl bg-rose-500/14 px-3 py-2.5 text-xs text-rose-600 dark:text-rose-300">
              {error}
            </div>
          )}

          {scannerOpen ? (
            <div className="space-y-2">
              <div className="relative overflow-hidden rounded-xl bg-black">
                <video ref={videoRef} playsInline muted className="h-56 w-full object-cover" />
                <button
                  type="button"
                  onClick={() => setScannerOpen(false)}
                  className="absolute right-2 top-2 rounded-full bg-black/60 p-1.5 text-white"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
              {scannerMsg && (
                <p className="text-[11px] leading-snug text-amber-600 dark:text-amber-300">
                  {scannerMsg}
                </p>
              )}
            </div>
          ) : (
            <button
              type="button"
              onClick={() => {
                setScannerMsg(null);
                setScannerOpen(true);
              }}
              className="flex h-11 w-full items-center justify-center gap-2 rounded-xl bg-violet-500/14 text-xs font-semibold text-violet-700 transition-colors hover:bg-violet-500/20 active:scale-[0.99] dark:text-violet-300"
            >
              <Camera className="h-4 w-4" />
              <span>Quét mã QR từ PrismReview Desktop</span>
            </button>
          )}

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
                  onChange={(e) => setHostUrl(e.target.value)}
                  placeholder="http://192.168.1.10:47892"
                  className="h-11 w-full bg-transparent font-mono text-xs text-[var(--text-primary)] outline-none placeholder:text-[var(--text-muted)]"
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
                    onChange={(e) => setCode(e.target.value)}
                    placeholder="123456"
                    className="h-11 w-full bg-transparent font-mono text-sm font-bold tracking-widest text-[var(--text-primary)] outline-none placeholder:font-normal placeholder:tracking-normal placeholder:text-[var(--text-muted)]"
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
                  className="h-11 w-full rounded-xl bg-[var(--bg-surface-2)] px-3 text-xs text-[var(--text-primary)] outline-none transition-shadow focus:ring-2 focus:ring-violet-500/35"
                />
              </div>
            </div>

            <button
              type="button"
              disabled={pairing}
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
            </button>
          </div>

          <div className="flex items-start gap-2 rounded-xl bg-[var(--bg-surface-2)]/60 p-2.5 text-[11px] leading-relaxed text-[var(--text-muted)]">
            <Shield className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-500" />
            <span>
              Mở <strong>Cài đặt → Ghép đôi Mobile (QR)</strong> trên PrismReview Desktop để bật cầu nối và lấy mã PIN. Mã nguồn dự án không bao giờ rời khỏi máy tính của bạn.
            </span>
          </div>
        </div>
      </div>
    </div>
  );
};
