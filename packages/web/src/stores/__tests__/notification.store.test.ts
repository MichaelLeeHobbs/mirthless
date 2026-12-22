import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import { useNotificationStore } from '../notification.store.js';

describe('notification store', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    useNotificationStore.setState({ notifications: [] });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('adds a notification', () => {
    useNotificationStore.getState().notify('hello', 'success');
    expect(useNotificationStore.getState().notifications).toHaveLength(1);
    expect(useNotificationStore.getState().notifications[0]?.message).toBe('hello');
  });

  it('dedupes identical message+severity within the dedupe window', () => {
    const { notify } = useNotificationStore.getState();
    notify('dup-message', 'error');
    notify('dup-message', 'error');
    expect(useNotificationStore.getState().notifications).toHaveLength(1);
  });

  it('does not dedupe different messages', () => {
    const { notify } = useNotificationStore.getState();
    notify('alpha-message', 'error');
    notify('beta-message', 'error');
    expect(useNotificationStore.getState().notifications).toHaveLength(2);
  });

  it('does not dedupe the same message at different severities', () => {
    const { notify } = useNotificationStore.getState();
    notify('sev-message', 'info');
    notify('sev-message', 'success');
    expect(useNotificationStore.getState().notifications).toHaveLength(2);
  });

  describe('with several at once (#648)', () => {
    const shown = (): string | undefined => useNotificationStore.getState().notifications[0]?.message;
    const raise = (...messages: ReadonlyArray<readonly [string, 'success' | 'error']>): void => {
      for (const [message, severity] of messages) useNotificationStore.getState().notify(message, severity);
    };

    it('shows each for its whole time, from when it comes on screen', () => {
      raise(['first started', 'success'], ['second did not start', 'error']);
      vi.advanceTimersByTime(3999);
      expect(shown()).toBe('first started');
      vi.advanceTimersByTime(1);
      expect(shown()).toBe('second did not start');
      vi.advanceTimersByTime(3999);
      expect(shown()).toBe('second did not start');
      vi.advanceTimersByTime(1);
      expect(shown()).toBeUndefined();
    });

    it('starts the time of the next one when someone closes the one on screen', () => {
      raise(['closed by hand', 'success'], ['shown after it', 'error']);
      vi.advanceTimersByTime(3000);
      useNotificationStore.getState().dismiss(useNotificationStore.getState().notifications[0]!.id);
      vi.advanceTimersByTime(3999);
      expect(shown()).toBe('shown after it');
      vi.advanceTimersByTime(1);
      expect(shown()).toBeUndefined();
    });

    it("shows a failure once: the page's words in place of the bare reason raised just before them", () => {
      raise(['on screen', 'success'], ['The channel is stopped.', 'error'], ['another', 'error'], ['Bulk reprocess failed: The channel is stopped.', 'error']);
      expect(useNotificationStore.getState().notifications.map((n) => n.message)).toEqual(['on screen', 'another', 'Bulk reprocess failed: The channel is stopped.']);
    });

    it('shows an error that comes again for its whole time, once', () => {
      raise(['The server is away.', 'error']);
      vi.advanceTimersByTime(3000);
      raise(['The server is away.', 'error']);
      expect(useNotificationStore.getState().notifications).toHaveLength(1);
      vi.advanceTimersByTime(3999);
      expect(shown()).toBe('The server is away.');
      vi.advanceTimersByTime(1);
      expect(shown()).toBeUndefined();
    });

    it('lets what waits have its turn while the error on screen keeps coming, and shows that once', () => {
      raise(['The audit log is away.', 'error'], ['another failure', 'error']);
      for (let i = 0; i < 2; i += 1) {
        vi.advanceTimersByTime(1900);
        raise(['The audit log is away.', 'error']);
        expect(useNotificationStore.getState().notifications).toHaveLength(2);
      }
      vi.advanceTimersByTime(200);
      expect(shown()).toBe('another failure');
    });

    it('shows a failure once when it comes again while its toast is up and its bare reason is raised first', () => {
      const failure = [['No such alert.', 'error'], ['Delete failed: No such alert.', 'error']] as const;
      raise(...failure);
      vi.advanceTimersByTime(2000);
      raise(...failure);
      expect(useNotificationStore.getState().notifications.map((n) => n.message)).toEqual(['Delete failed: No such alert.']);
    });

    it('shows a later failure with the same reason too', () => {
      raise(['still on screen', 'success'], ['No such channel.', 'error']);
      vi.advanceTimersByTime(1500);
      raise(['Bulk delete failed: No such channel.', 'error']);
      expect(useNotificationStore.getState().notifications).toHaveLength(3);
    });

    it('lets an error go before the successes that wait, after the one on screen and the errors before it', () => {
      raise(['on screen', 'success'], ['waits', 'success'], ['error one', 'error'], ['error two', 'error'], ['waits too', 'success']);
      expect(useNotificationStore.getState().notifications.map((n) => n.message)).toEqual(['on screen', 'error one', 'error two', 'waits', 'waits too']);
    });
  });

  it('auto-dismisses after the timeout', () => {
    useNotificationStore.getState().notify('dismiss-message', 'info');
    expect(useNotificationStore.getState().notifications).toHaveLength(1);
    vi.advanceTimersByTime(4000);
    expect(useNotificationStore.getState().notifications).toHaveLength(0);
  });
});
