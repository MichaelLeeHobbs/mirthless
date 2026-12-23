import { firstChars } from '../sandbox/first-chars.js';

export interface DestinationInfo {
  readonly name: string;
  /** Null for one that is not saved yet, which only a test run has. */
  readonly metaDataId: number | null;
  /** One that is switched off can be named, and is never sent to. */
  readonly enabled?: boolean | undefined;
}

/** A target can be anything a script passes by mistake, such as the whole message, and this goes into alerts. */
const MAX_TARGET_CHARS = 100;

export class DestinationSet {
  private readonly all: ReadonlyArray<DestinationInfo>;
  private active: ReadonlySet<DestinationInfo>;

  constructor(destinations: ReadonlyArray<DestinationInfo>) {
    this.all = destinations;
    this.active = new Set(destinations.filter(isEnabled));
  }

  removeAll(): void {
    this.active = new Set();
  }

  /**
   * Takes what Mirth's does: a name, a metaDataId, or a list of either. Like the other calls that change the
   * set, it answers with a warning for the script's log when the channel does not have all of them, or null.
   */
  remove(target: unknown): string | null {
    const named = this.resolve(target);
    this.active = new Set([...this.active].filter((d) => !named.includes(d)));
    return this.unknown('remove', target);
  }

  /** Throws when every target is unknown: the message would go nowhere (D-549). An empty list says that on purpose. */
  removeAllExcept(target: unknown): string | null {
    const named = this.resolve(target);
    const unknown = this.unknown('removeAllExcept', target);
    if (named.length === 0 && unknown !== null) throw new Error(unknown);
    this.active = new Set([...this.active].filter((d) => named.includes(d)));
    return unknown;
  }

  add(target: unknown): string | null {
    this.active = new Set([...this.active, ...this.resolve(target).filter(isEnabled)]);
    return this.unknown('add', target);
  }

  contains(target: unknown): boolean {
    const items = listed(target);
    return items.length > 0 && items.every((item) => {
      const named = this.all.filter((d) => isEnabled(d) && isNamed(d, item));
      return named.length > 0 && named.every((d) => this.active.has(d));
    });
  }

  /** Unknown names and ids are left out. A name stands for every destination that has it. */
  private resolve(target: unknown): readonly DestinationInfo[] {
    return listed(target).flatMap((item) => this.all.filter((d) => isNamed(d, item)));
  }

  private unknown(call: string, target: unknown): string | null {
    const missing = listed(target).filter((item) => !this.all.some((d) => isNamed(d, item)));
    if (missing.length === 0) return null;
    const asked = missing.map((item) => (typeof item === 'number' ? String(item) : `"${firstChars(String(item), MAX_TARGET_CHARS)}"`)).join(' or ');
    const has = this.all.map((d) => `"${d.name}" (${d.metaDataId === null ? 'not saved' : String(d.metaDataId)})`).join(', ');
    return `destinationSet.${call}: the channel has no destination ${asked}; it has ${has === '' ? 'none' : has}`;
  }

  getConnectorNames(): ReadonlyArray<string> {
    return [...new Set([...this.active].map((d) => d.name))];
  }

  getActiveMetaDataIds(): ReadonlySet<number> {
    return new Set(this.all.flatMap((d) => (d.metaDataId !== null && this.active.has(d) ? [d.metaDataId] : [])));
  }
}

function isEnabled(destination: DestinationInfo): boolean {
  return destination.enabled !== false;
}

function listed(target: unknown): readonly unknown[] {
  return Array.isArray(target) ? target : [target];
}

function isNamed(destination: DestinationInfo, item: unknown): boolean {
  return typeof item === 'number' ? destination.metaDataId === item : destination.name === String(item);
}

export function createDestinationSetProxy(set: DestinationSet): Record<string, unknown> {
  return {
    removeAll(): void { set.removeAll(); },
    remove(target: unknown): string | null { return set.remove(target); },
    removeAllExcept(target: unknown): string | null { return set.removeAllExcept(target); },
    add(target: unknown): string | null { return set.add(target); },
    contains(target: unknown): boolean { return set.contains(target); },
    getConnectorNames(): ReadonlyArray<string> { return set.getConnectorNames(); },
  };
}
