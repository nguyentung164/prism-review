import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Check,
  CheckCircle2,
  Copy,
  Globe,
  Loader2,
  QrCode,
  RefreshCw,
  Shield,
  ShieldAlert,
  Smartphone,
  Tablet,
  Trash2,
  Wifi,
  X
} from 'lucide-react';
import type {
  CompanionPairedDevice,
  CompanionPairingOffer,
  CompanionPermissionMode,
  CompanionStatusResponse
} from '@prism/shared';
import { apiClient } from '../api/client';

interface CompanionPairingModalProps {
  isOpen: boolean;
  onClose: () => void;
  liveStatus?: CompanionStatusResponse | null;
  recentlyPairedDevice?: CompanionPairedDevice | null;
  onStatusChange?: (status: CompanionStatusResponse) => void;
  onNotify?: (kind: 'success' | 'error' | 'info', title: string, description?: string) => void;
}

export const CompanionPairingModal: React.FC<CompanionPairingModalProps> = ({
  isOpen,
  onClose,
  liveStatus,
  recentlyPairedDevice,
  onStatusChange,
  onNotify
}) => {
  const [status, setStatus] = useState<CompanionStatusResponse | null>(() => liveStatus ?? null);
  const [offer, setOffer] = useState<CompanionPairingOffer | null>(
    () => liveStatus?.activePairing ?? null
  );
  const [pairedBannerDevice, setPairedBannerDevice] = useState<CompanionPairedDevice | null>(null);
  const [loading, setLoading] = useState(false);
  const [toggling, setToggling] = useState(false);
  const [generatingQr, setGeneratingQr] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const knownDeviceIdsRef = useRef<Set<string> | null>(null);

  const handleClose = useCallback(() => {
    setPairedBannerDevice(null);
    onClose();
  }, [onClose]);

  const applyStatusSnapshot = useCallback(
    (next: CompanionStatusResponse) => {
      const prevIds = knownDeviceIdsRef.current;
      const nextIds = new Set(next.devices.map((d) => d.id));
      if (prevIds) {
        const newlyPaired = next.devices.find((d) => !prevIds.has(d.id));
        if (newlyPaired) {
          setPairedBannerDevice(newlyPaired);
        }
      }
      setPairedBannerDevice((cur) => (cur && !nextIds.has(cur.id) ? null : cur));
      knownDeviceIdsRef.current = nextIds;
      setStatus(next);
      setOffer(next.activePairing ?? null);
      onStatusChange?.(next);
    },
    [onStatusChange]
  );

  const loadStatus = useCallback(
    async (silent = false) => {
      if (!silent) {
        setLoading(true);
        setError(null);
      }
      try {
        const next = await apiClient.getCompanionStatus();
        applyStatusSnapshot(next);
      } catch (err) {
        if (!silent) {
          setError(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (!silent) {
          setLoading(false);
        }
      }
    },
    [applyStatusSnapshot]
  );

  useEffect(() => {
    if (!isOpen) {
      knownDeviceIdsRef.current = null;
      setPairedBannerDevice(null);
      return;
    }
    void loadStatus(false);
  }, [isOpen, loadStatus]);

  // Apply real-time SSE snapshots pushed from App.tsx immediately
  useEffect(() => {
    if (!isOpen || !liveStatus) return;
    applyStatusSnapshot(liveStatus);
  }, [isOpen, liveStatus, applyStatusSnapshot]);

  // Highlight newly paired device pushed via SSE while modal is open (skip if already revoked)
  useEffect(() => {
    if (!isOpen || !recentlyPairedDevice) return;
    if (knownDeviceIdsRef.current && !knownDeviceIdsRef.current.has(recentlyPairedDevice.id)) {
      return;
    }
    setPairedBannerDevice(recentlyPairedDevice);
  }, [isOpen, recentlyPairedDevice]);

  // Lightweight fallback poll while open & waiting for pairing so UI never goes stale
  useEffect(() => {
    if (!isOpen || !status?.running) return;
    const poll = window.setInterval(() => {
      void loadStatus(true);
    }, 2500);
    return () => window.clearInterval(poll);
  }, [isOpen, status?.running, loadStatus]);

  useEffect(() => {
    if (!isOpen) return;
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        handleClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isOpen, handleClose]);

  const handleToggleBridge = async () => {
    if (!status || toggling) return;
    setToggling(true);
    setError(null);
    try {
      if (status.running) {
        const next = await apiClient.disableCompanion();
        setPairedBannerDevice(null);
        knownDeviceIdsRef.current = new Set(next.devices.map((d) => d.id));
        setStatus(next);
        setOffer(null);
        onStatusChange?.(next);
        onNotify?.('info', 'Đã tắt Remote Companion', 'Bridge LAN/Tailscale đã đóng hoàn toàn.');
      } else {
        const next = await apiClient.enableCompanion({ permissionMode: status.permissionMode });
        setStatus(next);
        const newOffer = await apiClient.createCompanionPairingCode({
          permissionMode: next.permissionMode
        });
        setOffer(newOffer);
        onNotify?.(
          'success',
          'Đã bật Remote Companion',
          `Đang lắng nghe cổng ${next.port}. Quét mã QR bằng điện thoại hoặc iPad để ghép đôi.`
        );
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setToggling(false);
    }
  };

  const handleChangePermission = async (mode: CompanionPermissionMode) => {
    if (!status || toggling) return;
    setToggling(true);
    setError(null);
    try {
      const next = status.running
        ? await apiClient.enableCompanion({ permissionMode: mode })
        : { ...status, permissionMode: mode };
      setStatus(next);
      if (next.running) {
        const refreshed = await apiClient.createCompanionPairingCode({ permissionMode: mode });
        setOffer(refreshed);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setToggling(false);
    }
  };

  const handleGenerateQr = async () => {
    if (generatingQr) return;
    setGeneratingQr(true);
    setError(null);
    try {
      const nextOffer = await apiClient.createCompanionPairingCode({
        permissionMode: status?.permissionMode ?? 'triage-only'
      });
      setPairedBannerDevice(null);
      setOffer(nextOffer);
      const nextStatus = await apiClient.getCompanionStatus();
      applyStatusSnapshot(nextStatus);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setGeneratingQr(false);
    }
  };

  const handleRevokeDevice = async (deviceId: string) => {
    try {
      const res = await apiClient.revokeCompanionDevice(deviceId);
      setPairedBannerDevice((cur) => (cur?.id === deviceId ? null : cur));
      knownDeviceIdsRef.current = new Set(res.status.devices.map((d) => d.id));
      setStatus(res.status);
      onStatusChange?.(res.status);
      onNotify?.('info', 'Đã thu hồi thiết bị', 'Token của thiết bị này đã bị vô hiệu hóa ngay.');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleRevokeAll = async () => {
    try {
      const res = await apiClient.revokeAllCompanionDevices();
      setPairedBannerDevice(null);
      knownDeviceIdsRef.current = new Set(res.status.devices.map((d) => d.id));
      setStatus(res.status);
      setOffer(null);
      onStatusChange?.(res.status);
      onNotify?.('info', 'Đã thu hồi tất cả thiết bị', `Đã ngắt quyền ${res.revokedCount} thiết bị.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleCopy = async (key: string, value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey((cur) => (cur === key ? null : cur)), 1800);
    } catch {
      onNotify?.('error', 'Không thể sao chép', value);
    }
  };

  if (!isOpen) return null;

  const remainingSecs = offer
    ? Math.max(0, Math.floor((new Date(offer.expiresAt).getTime() - nowMs) / 1000))
    : 0;
  const formattedCode = offer ? `${offer.code.slice(0, 3)} ${offer.code.slice(3)}` : '';

  return (
    <div
      className="fixed inset-0 z-[80] flex items-center justify-center bg-black/55 p-4 backdrop-blur-sm"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) handleClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="companion-pairing-modal-title"
        className="prism-modal animate-fade-slide-up flex max-h-[88vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl shadow-2xl"
      >
        {/* Header */}
        <div className="flex items-center justify-between bg-[var(--bg-elevated)]/65 px-5 py-3.5">
          <div className="flex items-center gap-2.5">
            <div className="flex h-8 w-8 items-center justify-center rounded-xl bg-violet-500/15 text-violet-600 dark:text-violet-300">
              <Smartphone className="h-4 w-4" />
            </div>
            <div>
              <h2
                id="companion-pairing-modal-title"
                className="text-sm font-semibold text-[var(--text-primary)]"
              >
                PrismReview Companion (iOS · iPadOS · Android)
              </h2>
              <p className="text-[11px] text-[var(--text-muted)]">
                Xem Trình chiếu 60s, Sơ đồ &amp; Triage PR từ điện thoại/iPad qua Wi-Fi hoặc Tailscale
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={handleClose}
            aria-label="Đóng"
            className="rounded-lg p-1.5 text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 space-y-4 overflow-y-auto px-5 py-4">
          {error && (
            <div className="rounded-xl bg-rose-500/12 px-3.5 py-2.5 text-xs text-rose-700 dark:text-rose-300">
              {error}
            </div>
          )}

          {/* Top Control Bar: Enable Switch + Permission Mode */}
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl bg-[var(--bg-surface)] p-3.5 shadow-[var(--shadow-card)]">
            <div className="flex items-center gap-2.5">
              <span
                className={`h-2.5 w-2.5 rounded-full ${
                  status?.running ? 'bg-emerald-500 shadow-[0_0_8px_rgba(16,185,129,0.7)]' : 'bg-slate-400'
                }`}
              />
              <div>
                <div className="text-xs font-semibold text-[var(--text-primary)]">
                  {status?.running
                    ? `Remote Companion đang bật (cổng ${status.port})`
                    : 'Remote Companion đang tắt (mặc định chỉ lắng nghe localhost)'}
                </div>
                <div className="text-[11px] text-[var(--text-muted)]">
                  Mọi thiết bị phải ghép đôi QR/PIN 1 lần và xác thực bằng token riêng 256-bit
                </div>
              </div>
            </div>

            <button
              type="button"
              disabled={loading || toggling}
              onClick={() => void handleToggleBridge()}
              className={`inline-flex h-8 items-center gap-1.5 rounded-lg px-3.5 text-xs font-semibold transition-colors disabled:opacity-55 ${
                status?.running
                  ? 'bg-rose-500/14 text-rose-700 hover:bg-rose-500/22 dark:text-rose-300'
                  : 'prism-btn-glow'
              }`}
            >
              {toggling && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              <span>{status?.running ? 'Tắt Bridge' : 'Bật & Tạo mã QR'}</span>
            </button>
          </div>

          {/* Permission Boundary Selector */}
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <button
              type="button"
              disabled={toggling}
              onClick={() => void handleChangePermission('triage-only')}
              className={`flex items-start gap-2.5 rounded-xl p-3 text-left transition-colors ${
                (status?.permissionMode ?? 'triage-only') === 'triage-only'
                  ? 'bg-violet-500/14'
                  : 'bg-[var(--bg-surface)]/70 hover:bg-[var(--bg-hover)]'
              }`}
            >
              <Shield className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
              <div>
                <div className="text-xs font-semibold text-[var(--text-primary)]">
                  Chỉ Triage &amp; Xuất PR (Khuyên dùng)
                </div>
                <div className="mt-0.5 text-[11px] leading-snug text-[var(--text-muted)]">
                  Xem PR 60s, Sơ đồ, Accept/Dismiss lỗi, xuất Draft GitHub. Khóa 403 mọi thao tác ghi file local &amp; mở IDE.
                </div>
              </div>
            </button>

            <button
              type="button"
              disabled={toggling}
              onClick={() => void handleChangePermission('full')}
              className={`flex items-start gap-2.5 rounded-xl p-3 text-left transition-colors ${
                status?.permissionMode === 'full'
                  ? 'bg-amber-500/14'
                  : 'bg-[var(--bg-surface)]/70 hover:bg-[var(--bg-hover)]'
              }`}
            >
              <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
              <div>
                <div className="text-xs font-semibold text-[var(--text-primary)]">
                  Toàn quyền (Full Control)
                </div>
                <div className="mt-0.5 text-[11px] leading-snug text-[var(--text-muted)]">
                  Cảnh báo: Cho phép thiết bị đã ghép đôi chạy quét PR mới, áp dụng bản vá (local patch), mở file trong IDE và thao tác cấu hình Engine trên máy tính này (vẫn khóa trang quản trị ghép đôi Companion).
                </div>
              </div>
            </button>
          </div>

          {/* Live Pairing Success Banner */}
          {pairedBannerDevice && (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl bg-emerald-500/14 px-4 py-3 text-emerald-800 dark:text-emerald-200">
              <div className="flex min-w-0 items-center gap-2.5">
                <CheckCircle2 className="h-5 w-5 shrink-0 text-emerald-500" />
                <div className="min-w-0">
                  <div className="truncate text-xs font-semibold">
                    Đã ghép đôi thành công với {pairedBannerDevice.deviceName}!
                  </div>
                  <div className="text-[11px] opacity-85">
                    {pairedBannerDevice.platform.toUpperCase()}
                    {pairedBannerDevice.remoteIp ? ` · ${pairedBannerDevice.remoteIp}` : ''} · Chế độ{' '}
                    {pairedBannerDevice.permissionMode === 'triage-only' ? 'Triage-Only' : 'Full Control'}.
                    Mọi thao tác duyệt lỗi từ điện thoại sẽ đồng bộ trực tiếp về máy tính này.
                  </div>
                </div>
              </div>
              <button
                type="button"
                disabled={generatingQr}
                onClick={() => void handleGenerateQr()}
                className="shrink-0 rounded-lg bg-emerald-500/18 px-2.5 py-1.5 text-[11px] font-semibold transition-colors hover:bg-emerald-500/26"
              >
                Tạo mã cho máy khác
              </button>
            </div>
          )}

          {/* QR Code + Pairing PIN + Detected LAN / Tailscale Addresses */}
          {status?.running && (
            <div className="grid grid-cols-1 gap-4 rounded-xl bg-[var(--bg-elevated)] p-4 sm:grid-cols-[200px_1fr]">
              <div className="flex flex-col items-center justify-center gap-2">
                {offer && remainingSecs > 0 ? (
                  <>
                    <div
                      className="overflow-hidden rounded-xl bg-white p-2 shadow-[var(--shadow-card)] [&>svg]:h-44 [&>svg]:w-44"
                      dangerouslySetInnerHTML={{ __html: offer.qrSvg }}
                    />
                    <div className="flex items-center gap-1.5 text-[11px] text-[var(--text-muted)]">
                      <span>Hết hạn sau</span>
                      <span className="font-mono font-semibold tabular-nums text-[var(--text-primary)]">
                        {Math.floor(remainingSecs / 60)}:{String(remainingSecs % 60).padStart(2, '0')}
                      </span>
                    </div>
                  </>
                ) : (
                  <button
                    type="button"
                    disabled={generatingQr}
                    onClick={() => void handleGenerateQr()}
                    className="flex h-44 w-44 flex-col items-center justify-center gap-2 rounded-xl bg-[var(--bg-surface)] text-xs font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                  >
                    {generatingQr ? (
                      <Loader2 className="h-6 w-6 animate-spin text-violet-500" />
                    ) : (
                      <QrCode className="h-7 w-7 text-violet-500" />
                    )}
                    <span>Tạo mã QR ghép đôi</span>
                  </button>
                )}
              </div>

              <div className="flex min-w-0 flex-col justify-between gap-3">
                <div className="space-y-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[11px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                      Mã PIN 6 số (dùng 1 lần)
                    </span>
                    <button
                      type="button"
                      disabled={generatingQr}
                      onClick={() => void handleGenerateQr()}
                      className="inline-flex items-center gap-1 rounded-md bg-[var(--bg-surface-2)] px-2 py-1 text-[11px] font-medium text-[var(--text-secondary)] transition-colors hover:text-[var(--text-primary)]"
                    >
                      <RefreshCw className={`h-3 w-3 ${generatingQr ? 'animate-spin' : ''}`} />
                      <span>Tạo mã mới</span>
                    </button>
                  </div>

                  {offer && remainingSecs > 0 ? (
                    <div className="flex items-center justify-between rounded-xl bg-[var(--bg-surface)] px-3.5 py-2">
                      <span className="font-mono text-2xl font-bold tracking-[0.22em] text-[var(--text-primary)]">
                        {formattedCode}
                      </span>
                      <button
                        type="button"
                        onClick={() => void handleCopy('pin', offer.code)}
                        className="inline-flex items-center gap-1 rounded-lg bg-violet-500/14 px-2.5 py-1 text-[11px] font-semibold text-violet-700 hover:bg-violet-500/22 dark:text-violet-300"
                      >
                        {copiedKey === 'pin' ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
                        <span>{copiedKey === 'pin' ? 'Đã chép' : 'Copy PIN'}</span>
                      </button>
                    </div>
                  ) : (
                    <div className="rounded-xl bg-[var(--bg-surface)] px-3 py-2 text-xs text-[var(--text-muted)]">
                      Bấm <strong>Tạo mã mới</strong> để sinh mã QR &amp; PIN 6 số (có hiệu lực 5 phút).
                    </div>
                  )}

                  {/* Detected Host Addresses */}
                  <div className="space-y-1">
                    <div className="text-[10.5px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                      Địa chỉ kết nối ({status.hostName})
                    </div>
                    {status.addresses.map((addr) => {
                      const fullUrl =
                        offer && remainingSecs > 0
                          ? `${addr.url}/?pair=${encodeURIComponent(offer.nonce)}&code=${encodeURIComponent(offer.code)}`
                          : addr.url;
                      return (
                        <div
                          key={addr.ip}
                          className="flex items-center justify-between gap-2 rounded-lg bg-[var(--bg-surface)]/80 px-2.5 py-1.5 text-[11px]"
                        >
                          <div className="flex min-w-0 items-center gap-1.5">
                            {addr.kind === 'tailscale' ? (
                              <Globe className="h-3.5 w-3.5 shrink-0 text-sky-500" />
                            ) : (
                              <Wifi className="h-3.5 w-3.5 shrink-0 text-emerald-500" />
                            )}
                            <span className="shrink-0 font-medium text-[var(--text-secondary)]">
                              {addr.label}:
                            </span>
                            <span className="truncate font-mono text-[var(--text-primary)]">
                              {addr.url}
                            </span>
                          </div>
                          <button
                            type="button"
                            onClick={() => void handleCopy(addr.ip, fullUrl)}
                            className="shrink-0 rounded bg-[var(--bg-surface-2)] px-2 py-0.5 text-[10.5px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                          >
                            {copiedKey === addr.ip ? 'Đã chép' : 'Copy link'}
                          </button>
                        </div>
                      );
                    })}
                  </div>
                </div>

                <div className="rounded-lg bg-violet-500/8 px-3 py-2 text-[11px] leading-relaxed text-[var(--text-secondary)]">
                  <strong>Mẹo cài nhanh trên iPhone / iPad / Android:</strong> Quét QR bằng Camera → mở trong Safari/Chrome → bấm{' '}
                  <strong>Chia sẻ → Thêm vào Màn hình chính (PWA)</strong>, hoặc mở bằng app{' '}
                  <strong>PrismReview Companion</strong> (iOS / Android).
                </div>
              </div>
            </div>
          )}

          {/* Paired Devices List */}
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <span className="text-[11px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                Thiết bị đã ghép đôi ({status?.devices.length ?? 0})
              </span>
              {(status?.devices.length ?? 0) > 0 && (
                <button
                  type="button"
                  onClick={() => void handleRevokeAll()}
                  className="text-[11px] font-medium text-rose-600 hover:underline dark:text-rose-400"
                >
                  Thu hồi tất cả
                </button>
              )}
            </div>

            {!status || status.devices.length === 0 ? (
              <div className="rounded-xl bg-[var(--bg-surface)]/70 px-4 py-5 text-center text-xs text-[var(--text-muted)]">
                Chưa có thiết bị di động nào được ghép đôi với máy này.
              </div>
            ) : (
              <div className="space-y-1.5">
                {status.devices.map((dev) => {
                  const lastSeenMs = Date.parse(dev.lastSeenAt) || 0;
                  const isActiveRecently = nowMs - lastSeenMs < 120_000;
                  const isNewlyPaired = pairedBannerDevice?.id === dev.id;
                  return (
                    <div
                      key={dev.id}
                      className={`flex items-center justify-between gap-3 rounded-xl px-3 py-2.5 shadow-[var(--shadow-card)] transition-colors ${
                        isNewlyPaired ? 'bg-emerald-500/12' : 'bg-[var(--bg-surface)]'
                      }`}
                    >
                      <div className="flex min-w-0 items-center gap-2.5">
                        <div className="relative shrink-0">
                          {dev.platform === 'ipados' ? (
                            <Tablet className="h-4 w-4 text-violet-500" />
                          ) : (
                            <Smartphone className="h-4 w-4 text-violet-500" />
                          )}
                          <span
                            className={`absolute -bottom-0.5 -right-0.5 h-2 w-2 rounded-full ${
                              isActiveRecently
                                ? 'bg-emerald-500 shadow-[0_0_6px_rgba(16,185,129,0.8)]'
                                : 'bg-slate-400'
                            }`}
                          />
                        </div>
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="truncate text-xs font-semibold text-[var(--text-primary)]">
                              {dev.deviceName}
                            </span>
                            {isNewlyPaired && (
                              <span className="rounded bg-emerald-500/18 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-700 dark:text-emerald-300">
                                Vừa ghép đôi
                              </span>
                            )}
                            <span className="rounded bg-[var(--bg-surface-2)] px-1.5 py-0.5 font-mono text-[10px] uppercase text-[var(--text-muted)]">
                              {dev.platform}
                            </span>
                            <span
                              className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${
                                dev.permissionMode === 'triage-only'
                                  ? 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'
                                  : 'bg-amber-500/12 text-amber-700 dark:text-amber-300'
                              }`}
                            >
                              {dev.permissionMode === 'triage-only' ? 'Triage-Only' : 'Full'}
                            </span>
                          </div>
                          <div className="text-[10.5px] text-[var(--text-muted)]">
                            {isActiveRecently ? 'Đang kết nối · ' : ''}
                            Hoạt động gần nhất: {new Date(dev.lastSeenAt).toLocaleString('vi-VN')}
                            {dev.remoteIp ? ` · ${dev.remoteIp}` : ''}
                          </div>
                        </div>
                      </div>

                      <button
                        type="button"
                        onClick={() => void handleRevokeDevice(dev.id)}
                        className="inline-flex shrink-0 items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-medium text-rose-600 transition-colors hover:bg-rose-500/12 dark:text-rose-400"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                        <span>Thu hồi</span>
                      </button>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
