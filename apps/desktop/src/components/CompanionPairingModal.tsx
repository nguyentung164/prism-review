import React, { useCallback, useEffect, useState } from 'react';
import {
  Check,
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
  CompanionPairingOffer,
  CompanionPermissionMode,
  CompanionStatusResponse
} from '@prism/shared';
import { apiClient } from '../api/client';

interface CompanionPairingModalProps {
  isOpen: boolean;
  onClose: () => void;
  onNotify?: (kind: 'success' | 'error' | 'info', title: string, description?: string) => void;
}

export const CompanionPairingModal: React.FC<CompanionPairingModalProps> = ({
  isOpen,
  onClose,
  onNotify
}) => {
  const [status, setStatus] = useState<CompanionStatusResponse | null>(null);
  const [offer, setOffer] = useState<CompanionPairingOffer | null>(null);
  const [loading, setLoading] = useState(false);
  const [toggling, setToggling] = useState(false);
  const [generatingQr, setGeneratingQr] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const loadStatus = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const next = await apiClient.getCompanionStatus();
      setStatus(next);
      if (next.activePairing) {
        setOffer(next.activePairing);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!isOpen) return;
    void loadStatus();
  }, [isOpen, loadStatus]);

  useEffect(() => {
    if (!isOpen || !offer) return;
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [isOpen, offer]);

  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isOpen, onClose]);

  const handleToggleBridge = async () => {
    if (!status || toggling) return;
    setToggling(true);
    setError(null);
    try {
      if (status.running) {
        const next = await apiClient.disableCompanion();
        setStatus(next);
        setOffer(null);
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
      setOffer(nextOffer);
      const nextStatus = await apiClient.getCompanionStatus();
      setStatus(nextStatus);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setGeneratingQr(false);
    }
  };

  const handleRevokeDevice = async (deviceId: string) => {
    try {
      const res = await apiClient.revokeCompanionDevice(deviceId);
      setStatus(res.status);
      onNotify?.('info', 'Đã thu hồi thiết bị', 'Token của thiết bị này đã bị vô hiệu hóa ngay.');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleRevokeAll = async () => {
    try {
      const res = await apiClient.revokeAllCompanionDevices();
      setStatus(res.status);
      setOffer(null);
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
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="prism-modal animate-fade-slide-up flex max-h-[88vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl shadow-2xl">
        {/* Header */}
        <div className="flex items-center justify-between border-b border-[var(--border-subtle)] px-5 py-3.5">
          <div className="flex items-center gap-2.5">
            <div className="flex h-8 w-8 items-center justify-center rounded-xl bg-violet-500/15 text-violet-600 dark:text-violet-300">
              <Smartphone className="h-4 w-4" />
            </div>
            <div>
              <h2 className="text-sm font-semibold text-[var(--text-primary)]">
                PrismReview Companion (iOS · iPadOS · Android)
              </h2>
              <p className="text-[11px] text-[var(--text-muted)]">
                Xem Trình chiếu 60s, Sơ đồ &amp; Triage PR từ điện thoại/iPad qua Wi-Fi hoặc Tailscale
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Đóng"
            className="rounded-lg p-1.5 text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 space-y-4 overflow-y-auto px-5 py-4">
          {error && (
            <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 px-3.5 py-2.5 text-xs text-rose-700 dark:text-rose-300">
              {error}
            </div>
          )}

          {/* Top Control Bar: Enable Switch + Permission Mode */}
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]/75 p-3.5">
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
              className={`flex items-start gap-2.5 rounded-xl border p-3 text-left transition-colors ${
                (status?.permissionMode ?? 'triage-only') === 'triage-only'
                  ? 'border-violet-500/45 bg-violet-500/10'
                  : 'border-[var(--border-subtle)] bg-[var(--bg-surface)]/50 hover:bg-[var(--bg-hover)]'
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
              className={`flex items-start gap-2.5 rounded-xl border p-3 text-left transition-colors ${
                status?.permissionMode === 'full'
                  ? 'border-amber-500/45 bg-amber-500/10'
                  : 'border-[var(--border-subtle)] bg-[var(--bg-surface)]/50 hover:bg-[var(--bg-hover)]'
              }`}
            >
              <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
              <div>
                <div className="text-xs font-semibold text-[var(--text-primary)]">
                  Toàn quyền (Full Control)
                </div>
                <div className="mt-0.5 text-[11px] leading-snug text-[var(--text-muted)]">
                  Cho phép thiết bị đã ghép đôi gọi thêm các thao tác quét PR mới (vẫn khóa trang quản trị Companion).
                </div>
              </div>
            </button>
          </div>

          {/* QR Code + Pairing PIN + Detected LAN / Tailscale Addresses */}
          {status?.running && (
            <div className="grid grid-cols-1 gap-4 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/70 p-4 sm:grid-cols-[200px_1fr]">
              <div className="flex flex-col items-center justify-center gap-2">
                {offer && remainingSecs > 0 ? (
                  <>
                    <div
                      className="overflow-hidden rounded-xl border border-slate-200 bg-white p-2 shadow-sm [&>svg]:h-44 [&>svg]:w-44"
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
                    className="flex h-44 w-44 flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-[var(--border-strong)] bg-[var(--bg-surface)]/60 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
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
              <div className="rounded-xl border border-dashed border-[var(--border-subtle)] px-4 py-5 text-center text-xs text-[var(--text-muted)]">
                Chưa có thiết bị di động nào được ghép đôi với máy này.
              </div>
            ) : (
              <div className="space-y-1.5">
                {status.devices.map((dev) => (
                  <div
                    key={dev.id}
                    className="flex items-center justify-between gap-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]/70 px-3 py-2"
                  >
                    <div className="flex min-w-0 items-center gap-2.5">
                      {dev.platform === 'ipados' ? (
                        <Tablet className="h-4 w-4 shrink-0 text-violet-500" />
                      ) : (
                        <Smartphone className="h-4 w-4 shrink-0 text-violet-500" />
                      )}
                      <div className="min-w-0">
                        <div className="flex items-center gap-2">
                          <span className="truncate text-xs font-semibold text-[var(--text-primary)]">
                            {dev.deviceName}
                          </span>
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
                ))}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
