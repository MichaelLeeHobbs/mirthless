import { create } from 'zustand';

type NotificationSeverity = 'success' | 'error' | 'warning' | 'info';

interface Notification {
  readonly id: number;
  readonly message: string;
  readonly severity: NotificationSeverity;
}

interface NotificationState {
  /** The first is on screen; the others wait for it to go. */
  readonly notifications: readonly Notification[];
}

interface NotificationActions {
  readonly notify: (message: string, severity?: NotificationSeverity) => void;
  readonly dismiss: (id: number) => void;
}

type NotificationStore = NotificationState & NotificationActions;

let nextId = 1;

// Lets the global mutation error toast and a call site's own coexist without
// showing the same message twice.
const DEDUPE_WINDOW_MS = 1500;
const recent = new Map<string, number>();

const SHOWN_MS = 4000;

/** An error goes before what waits, but for the errors before it. */
function inLine(waiting: readonly Notification[], next: Notification): readonly Notification[] {
  const at = next.severity === 'error' ? waiting.findIndex((n) => n.severity !== 'error') : -1;
  return at === -1 ? [...waiting, next] : [...waiting.slice(0, at), next, ...waiting.slice(at)];
}

/**
 * Whether `next` takes the place of an error raised before: it is the same one again, or that was the bare reason, which
 * the global handler raises just before the page raises it in its own words.
 */
function replaces(next: Notification, raised: Notification): boolean {
  if (raised.severity !== 'error' || next.severity !== 'error') return false;
  return next.message === raised.message || (recent.has(`error:${raised.message}`) && next.message.includes(raised.message));
}

export const useNotificationStore = create<NotificationStore>((set) => ({
  notifications: [],

  notify: (message: string, severity: NotificationSeverity = 'info'): void => {
    const dedupeKey = `${severity}:${message}`;
    const now = Date.now();
    // Prune expired entries so the map stays bounded over a long-running session.
    for (const [key, ts] of recent) {
      if (now - ts >= DEDUPE_WINDOW_MS) recent.delete(key);
    }
    const last = recent.get(dedupeKey);
    if (last !== undefined && now - last < DEDUPE_WINDOW_MS) {
      return;
    }
    recent.set(dedupeKey, now);

    const next: Notification = { id: nextId++, message, severity };
    set(({ notifications }) => {
      const [shown] = notifications;
      const waiting = notifications.slice(1).filter((n) => !replaces(next, n));
      if (!shown) return { notifications: [next] };
      if (!replaces(next, shown)) return { notifications: [shown, ...inLine(waiting, next)] };
      // Under its old id its time runs on, so an error that keeps coming does not hold up what waits.
      return { notifications: [waiting.length === 0 ? next : { ...next, id: shown.id }, ...waiting] };
    });
  },

  dismiss: (id: number): void => {
    set((state) => ({
      notifications: state.notifications.filter((n) => n.id !== id),
    }));
  },
}));

let shownId: number | undefined;
let shownTimer: ReturnType<typeof setTimeout> | undefined;

// A message's time starts when it comes on screen, so none goes unseen while it waits (#648).
useNotificationStore.subscribe(({ notifications: [shown], dismiss }) => {
  if (shown?.id === shownId) return;
  clearTimeout(shownTimer);
  shownId = shown?.id;
  if (shown) shownTimer = setTimeout(() => { dismiss(shown.id); }, SHOWN_MS);
});

export function useNotification(): { readonly notify: NotificationStore['notify'] } {
  const notify = useNotificationStore((state) => state.notify);
  return { notify };
}
