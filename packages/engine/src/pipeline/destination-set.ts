interface DestinationInfo {
  readonly name: string;
  readonly metaDataId: number;
  /** One that is switched off can be named, and is never sent to. */
  readonly enabled?: boolean | undefined;
}

export class DestinationSet {
  private readonly allDestinations: ReadonlyArray<DestinationInfo>;
  private readonly active: Set<number>;

  constructor(destinations: ReadonlyArray<DestinationInfo>) {
    this.allDestinations = destinations;
    this.active = new Set(destinations.filter((d) => d.enabled !== false).map((d) => d.metaDataId));
  }

  removeAll(): void {
    this.active.clear();
  }

  /**
   * Takes what Mirth's does: a name, a metaDataId, or a list of either. Like the other calls that take one,
   * it answers with a warning for the script's log when the channel does not have all of them, or null.
   */
  remove(target: unknown): string | null {
    for (const id of this.resolve(target)) this.active.delete(id);
    return this.unknown('remove', target);
  }

  /** Throws when every target is unknown: the message would go nowhere (D-549). An empty list says that on purpose. */
  removeAllExcept(target: unknown): string | null {
    const named = this.resolve(target);
    const unknown = this.unknown('removeAllExcept', target);
    if (named.length === 0 && unknown !== null) throw new Error(unknown);
    const keep = named.filter((id) => this.active.has(id));
    this.active.clear();
    for (const id of keep) this.active.add(id);
    return unknown;
  }

  add(target: unknown): string | null {
    for (const id of this.resolve(target)) {
      if (this.allDestinations.some((d) => d.metaDataId === id && d.enabled !== false)) this.active.add(id);
    }
    return this.unknown('add', target);
  }

  contains(target: unknown): boolean {
    const ids = this.resolve(target);
    return ids.length > 0 && ids.every((id) => this.active.has(id));
  }

  /** Unknown names and ids are left out. A name stands for every destination that has it. */
  private resolve(target: unknown): number[] {
    return listed(target).flatMap((item) => this.allDestinations.filter((d) => isNamed(d, item)).map((d) => d.metaDataId));
  }

  private unknown(call: string, target: unknown): string | null {
    const missing = listed(target).filter((item) => !this.allDestinations.some((d) => isNamed(d, item)));
    if (missing.length === 0) return null;
    const asked = missing.map((item) => (typeof item === 'number' ? String(item) : JSON.stringify(String(item)))).join(' or ');
    const has = this.allDestinations.map((d) => `${JSON.stringify(d.name)} (${String(d.metaDataId)})`).join(', ');
    return `destinationSet.${call}: the channel has no destination ${asked}; it has ${has === '' ? 'none' : has}`;
  }

  getConnectorNames(): ReadonlyArray<string> {
    const names = [...this.active].map((id) => this.allDestinations.find((d) => d.metaDataId === id)!.name);
    return [...new Set(names)];
  }

  getActiveMetaDataIds(): ReadonlySet<number> {
    return new Set(this.allDestinations.map((d) => d.metaDataId).filter((id) => this.active.has(id)));
  }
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
