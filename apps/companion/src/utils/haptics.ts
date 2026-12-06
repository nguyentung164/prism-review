export type HapticStyle =
  | 'light'
  | 'medium'
  | 'heavy'
  | 'selection'
  | 'success'
  | 'warning'
  | 'error';

/**
 * Triggers crisp native iOS Taptic Engine feedback inside the Tauri iOS app
 * (via `trigger_ios_haptic` -> UIImpactFeedbackGenerator / UINotificationFeedbackGenerator / UISelectionFeedbackGenerator)
 * and falls back gracefully to `navigator.vibrate` on Android / mobile browsers.
 */
export function triggerHaptic(style: HapticStyle = 'light'): void {
  try {
    const tauriInvoke = (
      window as unknown as {
        __TAURI_INTERNALS__?: {
          invoke?: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;
        };
      }
    ).__TAURI_INTERNALS__?.invoke;

    if (typeof tauriInvoke === 'function') {
      void tauriInvoke('trigger_ios_haptic', { style }).catch(() => {});
      return;
    }

    if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
      const userActivation = (navigator as Navigator & { userActivation?: { hasBeenActive?: boolean } })
        .userActivation;
      if (userActivation && userActivation.hasBeenActive === false) {
        return;
      }
      const pattern =
        style === 'success'
          ? [10, 30, 14]
          : style === 'error'
            ? [18, 35, 18]
            : style === 'warning'
              ? [14, 28, 10]
              : style === 'heavy'
                ? 16
                : style === 'medium'
                  ? 12
                  : 7;
      navigator.vibrate(pattern);
    }
  } catch {
    // Ignore unsupported environments
  }
}
