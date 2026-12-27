// Sends screen errors to the server's error list (Settings > Sign-ins & errors).
// Failed API calls are not sent: the server already records its own errors, and a lost connection is not a fault.
import { ApiError } from './api';

const MAX_PER_PAGE = 5;
const NOISE = /ResizeObserver loop|^Script error\.?$|fetch|network|load failed|dynamically imported module|abort/i;
const sent = new Set<string>();

/** The message to report, or null when the error is not the portal's fault. */
export function reportable(error: unknown, file: string | undefined, origin: string): string | null {
  if (error instanceof ApiError) return null;
  // Browser extensions run in the page too.
  if (file && !file.startsWith(origin)) return null;
  const message = error instanceof Error ? `${error.name}: ${error.message}` : typeof error === 'string' ? error : '';
  return !message || NOISE.test(error instanceof Error ? error.message : message) ? null : message.slice(0, 300);
}

function report(error: unknown, file?: string) {
  const message = reportable(error, file, location.origin);
  if (!message || sent.has(message) || sent.size >= MAX_PER_PAGE) return;
  sent.add(message);
  // Plain fetch, not api(): this must not show "Saved" or sign anyone out.
  void fetch('/api/my/screen-error', {
    method: 'POST', credentials: 'same-origin', keepalive: true, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ message, path: location.pathname }),
  }).catch(() => undefined);
}

export function watchErrors() {
  window.addEventListener('error', (e) => report(e.error ?? e.message, e.filename));
  window.addEventListener('unhandledrejection', (e) => { if (e.reason instanceof Error) report(e.reason); });
}
