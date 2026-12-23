import { regexError } from '@galvanigraph/core-models';
import { activeMsBetween, isActiveAt } from './active-hours.js';
import { judgeErrorRate, judgeQueues, NOT_WATCHED, type QueueReading, type QueueWatch } from './alert-conditions.js';
import type { LoadedAlert, ChannelErrorEvent } from './alert-evaluator.js';
import { coversChannel, evaluateAlerts } from './alert-evaluator.js';
import { OutcomeWindow, type Outcomes } from './outcome-window.js';
import { asksWhenCleared, dispatchActions, dispatchCleared, type ActionDispatcherDeps } from './action-dispatcher.js';
import { OpenAlerts, sameAlert } from './open-alerts.js';

export const DEFAULT_REALERT_INTERVAL_MS = 60_000;

const MINUTE_MS = 60_000;

export interface AlertManagerDeps extends ActionDispatcherDeps {
  /** Ends what is still to say that the alert is over. Whether there was any. */
  readonly takeBack: (alertId: string, channelId: string) => boolean;
}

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
  /** Since when every message was counted: from the deploy, or the last start, on. */
  private ratesSince: number | null = null;

  /** The caller keeps `open` for the next deploy. */
  constructor(private readonly deps: AlertManagerDeps, private readonly open: OpenAlerts = new OpenAlerts()) {}

  /**
   * Also on a channel that is running. An alert that did not change keeps its count and its interval;
   * one that did starts again.
   */
  loadAlerts(alerts: readonly LoadedAlert[]): void {
    const before = new Map(this.alerts.map((alert) => [alert.id, alert]));
    this.alerts = alerts.map((alert) => {
      const known = before.get(alert.id);
      return known && sameAlert(known, alert) ? known : alert;
    });
    this.open.keep(this.alerts);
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

  handleEvent(event: ChannelErrorEvent): void {
    for (const alert of evaluateAlerts(event, this.alerts)) {
      if (this.isThrottled(alert, event.timestamp) || this.isMaxedOut(alert)) continue;
      this.recordAlert(alert.id, event.timestamp);
      dispatchActions(alert, event, this.deps);
    }
  }

  /** Each silence alerts once, then repeats per reAlertIntervalMs (if set) until a message arrives. */
  checkSilence(channelId: string, lastActivityAt: number, now: number): void {
    for (const alert of this.alerts) {
      if (!alert.enabled || alert.trigger.type !== 'NO_MESSAGES' || !coversChannel(alert, channelId)) continue;
      const { windowMinutes, activeHours } = alert.trigger;
      const windowMs = windowMinutes * MINUTE_MS;
      if (now - lastActivityAt < windowMs) continue;
      if (activeHours && !(isActiveAt(activeHours, now) && activeMsBetween(activeHours, lastActivityAt, now, windowMs) >= windowMs)) continue;
      this.takeBackOver(alert, channelId);
      if (!this.shouldRealertSilence(alert, lastActivityAt, now)) continue;

      this.recordAlert(alert.id, now);
      this.silenceAlertedFor.set(alert.id, lastActivityAt);
      this.open.add(alert);
      dispatchActions(alert, {
        channelId,
        errorTypes: ['NO_MESSAGES'],
        errorMessage: `No messages received in the last ${String(windowMinutes)} minutes${activeHours ? ' of its active hours' : ''}`,
        timestamp: now,
      }, this.deps);
    }
  }

  /** The channel received a message. */
  endSilence(channelId: string, now: number): void {
    for (const alert of this.alerts) {
      if (alert.trigger.type === 'NO_MESSAGES' && this.open.end(alert)) this.tellOver(alert, { channelId, errorTypes: ['NO_MESSAGES'], errorMessage: 'It is over: the channel receives messages again', timestamp: now });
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

  /** `readings` holds every queue of the channel, the empty ones too. */
  checkQueues(channelId: string, readings: readonly QueueReading[], now: number): void {
    for (const alert of this.alerts) {
      if (!alert.enabled || alert.trigger.type !== 'QUEUE_DEPTH' || !coversChannel(alert, channelId)) continue;
      this.warnOfDeadQueue(alert, alert.trigger.destination, readings);
      const { watch, problem, over } = judgeQueues(alert.trigger, readings, this.queueWatches.get(alert.id) ?? NOT_WATCHED, now);
      this.queueWatches.set(alert.id, watch);
      const event = { channelId, errorTypes: ['QUEUE_DEPTH'], timestamp: now } as const;
      if (!over) this.takeBackOver(alert, channelId);
      this.tellOnce(alert, event, problem);
      this.open.seen(alert, readings);
      if (over && this.open.end(alert, readings)) this.tellOver(alert, { ...event, errorMessage: 'It is over: the queues are within the limits of the alert again' });
    }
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

  /** The channel does not run, so few or no failures are no news. */
  forgetRates(): void {
    this.ratesSince = null;
  }

  countOutcome(outcome: Outcomes, now: number): void {
    this.outcomes.add(outcome, now);
  }

  checkErrorRate(channelId: string, now: number): void {
    this.ratesSince ??= now;
    for (const alert of this.alerts) {
      if (!alert.enabled || alert.trigger.type !== 'ERROR_RATE' || !coversChannel(alert, channelId)) continue;
      const windowMs = alert.trigger.windowMinutes * MINUTE_MS;
      const { problem, over } = judgeErrorRate(alert.trigger, this.outcomes.since(now - windowMs));
      const event = { channelId, errorTypes: ['ERROR_RATE'], timestamp: now } as const;
      if (problem !== null) this.takeBackOver(alert, channelId);
      this.tellOnce(alert, event, problem);
      const wholeWindow = now - this.ratesSince >= windowMs;
      if (over && wholeWindow && this.open.end(alert)) this.tellOver(alert, { ...event, errorMessage: 'It is over: no more messages fail than the alert allows' });
    }
  }

  /** Once for as long as there is a problem, and then per reAlertIntervalMs, if set. */
  private tellOnce(alert: LoadedAlert, event: Omit<ChannelErrorEvent, 'errorMessage'>, problem: string | null): void {
    if (problem === null) {
      this.toldOf.delete(alert.id);
      return;
    }
    if (this.isMaxedOut(alert) || this.isThrottled(alert, event.timestamp)) return;
    if (this.toldOf.has(alert.id) && !alert.reAlertIntervalMs) return;
    this.recordAlert(alert.id, event.timestamp);
    this.toldOf.add(alert.id);
    this.open.add(alert);
    dispatchActions(alert, { ...event, errorMessage: problem }, this.deps);
  }

  /** The most alerts are then counted from the start again: else the next trouble would reach nobody, while what this closes shows that all is well. */
  private tellOver(alert: LoadedAlert, event: ChannelErrorEvent): void {
    dispatchCleared(alert, event, this.deps);
    const state = this.throttleState.get(alert.id);
    if (state && alert.actions.some(asksWhenCleared)) this.throttleState.set(alert.id, { ...state, alertCount: 0 });
  }

  /** Also when no alert goes out now, because of its interval or its most alerts: nobody would open again what it closes. */
  private takeBackOver(alert: LoadedAlert, channelId: string): void {
    if (this.deps.takeBack(alert.id, channelId)) this.open.add(alert);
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
