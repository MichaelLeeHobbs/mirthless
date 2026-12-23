import { regexError } from '@galvanigraph/core-models';
import { activeMsBetween, isActiveAt } from './active-hours.js';
import { judgeErrorRate, judgeQueues, NOT_WATCHED, type QueueReading, type QueueWatch } from './alert-conditions.js';
import type { LoadedAlert, ChannelErrorEvent } from './alert-evaluator.js';
import { coversChannel, evaluateAlerts } from './alert-evaluator.js';
import { OutcomeWindow, type Outcomes } from './outcome-window.js';
import { dispatchActions, type ActionDispatcherDeps } from './action-dispatcher.js';

export const DEFAULT_REALERT_INTERVAL_MS = 60_000;

const MINUTE_MS = 60_000;

interface AlertThrottleState {
  lastAlertAt: number;
  alertCount: number;
}

export class AlertManager {
  private alerts: readonly LoadedAlert[] = [];
  private readonly throttleState = new Map<string, AlertThrottleState>();
  /** NO_MESSAGES: the lastActivityAt each alert last fired for, so one silence alerts once. */
  private readonly silenceAlertedFor = new Map<string, number>();
  private readonly queueWatches = new Map<string, QueueWatch>();
  /** Queue and error rate alerts whose condition still holds since they were sent. */
  private readonly toldOf = new Set<string>();
  /** Queue alerts whose destination was missing at the last check. */
  private readonly deadQueues = new Set<string>();
  private readonly outcomes = new OutcomeWindow();
  private deps: ActionDispatcherDeps;

  constructor(deps: ActionDispatcherDeps) {
    this.deps = deps;
  }

  /**
   * Also on a channel that is running. An alert that did not change keeps its count and its interval;
   * one that did starts again.
   */
  loadAlerts(alerts: readonly LoadedAlert[]): void {
    const before = new Map(this.alerts.map((alert) => [alert.id, alert]));
    // An unchanged alert stays the same object: a check under way then finds that it is still in force.
    this.alerts = alerts.map((alert) => {
      const known = before.get(alert.id);
      return known && JSON.stringify(known) === JSON.stringify(alert) ? known : alert;
    });
    const unchanged = new Set(this.alerts.filter((alert) => before.get(alert.id) === alert).map((alert) => alert.id));
    for (const id of before.keys()) {
      if (!unchanged.has(id)) this.resetAlert(id);
    }
    this.outcomes.keep(Math.max(0, ...this.alerts.map(({ enabled, trigger }) => (enabled && trigger.type === 'ERROR_RATE' ? trigger.windowMinutes * MINUTE_MS : 0))));
    for (const alert of this.alerts) {
      if (!unchanged.has(alert.id)) this.warnOfBadRegex(alert);
    }
  }

  /** Saved before the API refused one, or written to the database. */
  private warnOfBadRegex(alert: LoadedAlert): void {
    const errMsg = alert.enabled && alert.trigger.type === 'CHANNEL_ERROR' && alert.trigger.regex ? regexError(alert.trigger.regex) : null;
    if (errMsg === null) return;
    this.deps.logger.warn(
      { alertId: alert.id, alertName: alert.name, channelName: this.deps.channelName, errMsg },
      `Alert "${alert.name}" never fires: its regex filter does not compile`,
    );
  }

  getAlerts(): readonly LoadedAlert[] {
    return this.alerts;
  }

  async handleEvent(event: ChannelErrorEvent): Promise<void> {
    for (const { id } of evaluateAlerts(event, this.alerts)) {
      // As it is now: alerts can be loaded again while one before it is being sent.
      const [alert] = evaluateAlerts(event, this.alerts.filter((a) => a.id === id));
      if (!alert || this.isThrottled(alert, event.timestamp)) continue;
      if (this.isMaxedOut(alert)) continue;

      // Record before sending: errors arrive in bursts, and the ones that
      // arrive while this alert is still being sent must count as throttled.
      this.recordAlert(alert.id, event.timestamp);
      await dispatchActions(alert, event, this.deps);
    }
  }

  /** Each silence alerts once, then repeats per reAlertIntervalMs (if set) until a message arrives. */
  async checkSilence(channelId: string, lastActivityAt: number, now: number): Promise<void> {
    for (const alert of this.alerts) {
      if (!alert.enabled || alert.trigger.type !== 'NO_MESSAGES' || !coversChannel(alert, channelId)) continue;
      const { windowMinutes, activeHours } = alert.trigger;
      const windowMs = windowMinutes * MINUTE_MS;
      if (now - lastActivityAt < windowMs) continue;
      if (activeHours && !(isActiveAt(activeHours, now) && activeMsBetween(activeHours, lastActivityAt, now, windowMs) >= windowMs)) continue;
      // Changed or removed while one before it was being sent: the next check takes it as it is now.
      if (!this.alerts.includes(alert) || !this.shouldRealertSilence(alert, lastActivityAt, now)) continue;

      this.recordAlert(alert.id, now);
      this.silenceAlertedFor.set(alert.id, lastActivityAt);
      await dispatchActions(alert, {
        channelId,
        errorTypes: ['NO_MESSAGES'],
        errorMessage: `No messages received in the last ${String(windowMinutes)} minutes${activeHours ? ' of its active hours' : ''}`,
        timestamp: now,
      }, this.deps);
    }
  }

  private shouldRealertSilence(alert: LoadedAlert, lastActivityAt: number, now: number): boolean {
    if (this.isMaxedOut(alert)) return false;
    if (this.silenceAlertedFor.get(alert.id) !== lastActivityAt) return true;
    if (!alert.reAlertIntervalMs) return false;
    return !this.isThrottled(alert, now);
  }

  /** Whether any alert needs the queues of this channel read. */
  watchesQueues(channelId: string): boolean {
    return this.alerts.some((alert) => alert.enabled && alert.trigger.type === 'QUEUE_DEPTH' && coversChannel(alert, channelId));
  }

  /** `readings` holds every queue of the channel, the empty ones too. Each alert is judged before any is sent. */
  async checkQueues(channelId: string, readings: readonly QueueReading[], now: number): Promise<void> {
    await Promise.all(this.alerts.map((alert) => {
      if (!alert.enabled || alert.trigger.type !== 'QUEUE_DEPTH' || !coversChannel(alert, channelId)) return undefined;
      this.warnOfDeadQueue(alert, alert.trigger.destination, readings);
      const { watch, problem } = judgeQueues(alert.trigger, readings, this.queueWatches.get(alert.id) ?? NOT_WATCHED, now);
      this.queueWatches.set(alert.id, watch);
      return this.tellOnce(alert, { channelId, errorTypes: ['QUEUE_DEPTH'], timestamp: now }, problem);
    }));
  }

  /** No reading looks like an empty queue. A destination that is added again has another number. */
  private warnOfDeadQueue(alert: LoadedAlert, destination: number | null, readings: readonly QueueReading[]): void {
    if (destination === null || readings.some((r) => r.metaDataId === destination)) {
      this.deadQueues.delete(alert.id);
      return;
    }
    if (this.deadQueues.has(alert.id)) return;
    this.deadQueues.add(alert.id);
    this.deps.logger.warn(
      { alertId: alert.id, alertName: alert.name, channelName: this.deps.channelName, destination },
      `Alert "${alert.name}" never fires: the channel does not have the destination it watches`,
    );
  }

  /** The queues do not send, so what waits on them is no news. A start gets the full time again. */
  forgetQueues(): void {
    for (const id of this.queueWatches.keys()) this.toldOf.delete(id);
    this.queueWatches.clear();
  }

  countOutcome(outcome: Outcomes, now: number): void {
    this.outcomes.add(outcome, now);
  }

  async checkErrorRate(channelId: string, now: number): Promise<void> {
    await Promise.all(this.alerts.map((alert) => {
      if (!alert.enabled || alert.trigger.type !== 'ERROR_RATE' || !coversChannel(alert, channelId)) return undefined;
      const problem = judgeErrorRate(alert.trigger, this.outcomes.since(now - alert.trigger.windowMinutes * MINUTE_MS));
      return this.tellOnce(alert, { channelId, errorTypes: ['ERROR_RATE'], timestamp: now }, problem);
    }));
  }

  /** Once for as long as there is a problem, and then per reAlertIntervalMs, if set. */
  private async tellOnce(alert: LoadedAlert, event: Omit<ChannelErrorEvent, 'errorMessage'>, problem: string | null): Promise<void> {
    if (problem === null) {
      this.toldOf.delete(alert.id);
      return;
    }
    if (this.isMaxedOut(alert) || this.isThrottled(alert, event.timestamp)) return;
    if (this.toldOf.has(alert.id) && !alert.reAlertIntervalMs) return;
    this.recordAlert(alert.id, event.timestamp);
    this.toldOf.add(alert.id);
    await dispatchActions(alert, { ...event, errorMessage: problem }, this.deps);
  }

  resetAlert(alertId: string): void {
    this.throttleState.delete(alertId);
    this.silenceAlertedFor.delete(alertId);
    this.queueWatches.delete(alertId);
    this.deadQueues.delete(alertId);
    this.toldOf.delete(alertId);
  }

  clearThrottleState(): void {
    this.throttleState.clear();
    this.silenceAlertedFor.clear();
    this.queueWatches.clear();
    this.toldOf.clear();
  }

  private isThrottled(alert: LoadedAlert, now: number): boolean {
    // No interval set: one alert a minute, so an outage that fails every
    // message does not send an email per message. 0 asks for every event.
    const interval = alert.reAlertIntervalMs ?? DEFAULT_REALERT_INTERVAL_MS;
    if (interval === 0) return false;
    const state = this.throttleState.get(alert.id);
    if (!state) return false;
    return (now - state.lastAlertAt) < interval;
  }

  private isMaxedOut(alert: LoadedAlert): boolean {
    if (alert.maxAlerts === null) return false;
    const state = this.throttleState.get(alert.id);
    if (!state) return false;
    return state.alertCount >= alert.maxAlerts;
  }

  private recordAlert(alertId: string, timestamp: number): void {
    const existing = this.throttleState.get(alertId);
    this.throttleState.set(alertId, {
      lastAlertAt: timestamp,
      alertCount: (existing?.alertCount ?? 0) + 1,
    });
  }
}
