export interface Outcomes {
  readonly messages: number;
  readonly failed: number;
}

interface Slot {
  readonly from: number;
  messages: number;
  failed: number;
}

/** How exactly the start of a window is kept. */
const SLOT_MS = 10_000;

/** How many messages a channel ran, and how many failed, for as long back as an alert asks. */
export class OutcomeWindow {
  private slots: Slot[] = [];
  private keepMs = 0;

  /** 0 keeps nothing. */
  keep(ms: number): void {
    this.keepMs = ms;
    if (ms === 0) this.slots = [];
  }

  /** A queue that gives up on a message that was counted when it ran adds a failure and no message. */
  add({ messages, failed }: Outcomes, now: number): void {
    if (this.keepMs === 0) return;
    let slot = this.slots.at(-1);
    if (slot === undefined || now - slot.from >= SLOT_MS) {
      this.slots = this.slots.filter(({ from }) => from > now - this.keepMs);
      slot = { from: now, messages: 0, failed: 0 };
      this.slots.push(slot);
    }
    slot.messages += messages;
    slot.failed += failed;
  }

  since(from: number): Outcomes {
    let messages = 0;
    let failed = 0;
    for (const slot of this.slots) {
      if (slot.from <= from) continue;
      messages += slot.messages;
      failed += slot.failed;
    }
    return { messages, failed };
  }
}
