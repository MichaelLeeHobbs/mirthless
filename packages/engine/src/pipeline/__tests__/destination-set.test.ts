import { describe, it, expect, beforeEach } from 'vitest';
import { DestinationSet, createDestinationSetProxy } from '../destination-set.js';

const DESTINATIONS = [
  { name: 'Lab', metaDataId: 1 },
  { name: 'Pharmacy', metaDataId: 2 },
  { name: 'Billing', metaDataId: 3 },
] as const;

describe('DestinationSet', () => {
  let ds: DestinationSet;

  beforeEach(() => {
    ds = new DestinationSet(DESTINATIONS);
  });

  it('initializes with all destinations active', () => {
    expect(ds.contains('Lab')).toBe(true);
    expect(ds.contains('Pharmacy')).toBe(true);
    expect(ds.contains('Billing')).toBe(true);
  });

  it('removeAllExcept keeps every destination in a list, as Mirth scripts pass them', () => {
    ds.removeAllExcept(['Lab', 'Billing']);
    expect(ds.getConnectorNames()).toEqual(['Lab', 'Billing']);
  });

  it('removeAllExcept and remove accept metaDataIds', () => {
    ds.removeAllExcept([2, 3]);
    ds.remove(3);
    expect([...ds.getActiveMetaDataIds()]).toEqual([2]);
  });

  it('a metaDataId is one destination, also when another has its name, and a name is all that have it', () => {
    const twins = new DestinationSet([{ name: 'Lab', metaDataId: 1 }, { name: 'Lab', metaDataId: 2 }, { name: 'Billing', metaDataId: 3 }]);
    twins.removeAllExcept(2);
    expect([...twins.getActiveMetaDataIds()]).toEqual([2]);
    expect([twins.contains(1), twins.contains(2), twins.contains('Lab')]).toEqual([false, true, false]);
    twins.add(['Lab', 3]);
    expect([...twins.getActiveMetaDataIds()]).toEqual([1, 2, 3]);
    expect(twins.getConnectorNames()).toEqual(['Lab', 'Billing']);
    twins.remove('Lab');
    expect([...twins.getActiveMetaDataIds()]).toEqual([3]);
  });

  it('removeAllExcept does not bring back one that was removed', () => {
    ds.remove('Lab');
    ds.removeAllExcept(['Lab', 'Billing']);
    expect(ds.getConnectorNames()).toEqual(['Billing']);
  });

  it.each([
    ['Unknown', '"Unknown"'], [['Nowhere', 9], '"Nowhere" or 9'], [4, '4'],
  ])('PIPE-RTE-10: removeAllExcept with no known destination fails and removes none: %j', (target, asked) => {
    expect(() => ds.removeAllExcept(target)).toThrow(`destinationSet.removeAllExcept: the channel has no destination ${asked}; it has "Lab" (1), "Pharmacy" (2), "Billing" (3)`);
    expect(ds.getConnectorNames()).toEqual(['Lab', 'Pharmacy', 'Billing']);
  });

  it('removeAllExcept with an empty list removes them all', () => {
    expect(ds.removeAllExcept([])).toBeNull();
    expect(ds.getConnectorNames()).toEqual([]);
  });

  it('PIPE-RTE-10: tells which of the targets the channel does not have, and goes on with the others', () => {
    const has = 'it has "Lab" (1), "Pharmacy" (2), "Billing" (3)';
    expect(ds.removeAllExcept(['Lab', 'Labb'])).toBe(`destinationSet.removeAllExcept: the channel has no destination "Labb"; ${has}`);
    expect(ds.getConnectorNames()).toEqual(['Lab']);
    expect(ds.remove(['Lab', 7])).toBe(`destinationSet.remove: the channel has no destination 7; ${has}`);
    expect(ds.getConnectorNames()).toEqual([]);
    expect(ds.add(['Billing', 'Bill'])).toBe(`destinationSet.add: the channel has no destination "Bill"; ${has}`);
    expect(ds.getConnectorNames()).toEqual(['Billing']);
    expect(ds.remove('Lab')).toBeNull();
  });

  it('contains goes by the destinations that are switched on, and is false for a list with one the channel does not have', () => {
    const twins = new DestinationSet([{ name: 'Lab', metaDataId: 1 }, { name: 'Lab', metaDataId: 2, enabled: false }, { name: 'Old', metaDataId: 3, enabled: false }]);
    expect(['Lab', 1, ['Lab', 1], 2, 'Old', ['Lab', 'Old'], ['Lab', 'Labb'], 'Labb', []].map((target) => twins.contains(target)))
      .toEqual([true, true, true, false, false, false, false, false, false]);
  });

  it('knows a destination that has no number yet by its name', () => {
    const unsaved = new DestinationSet([{ name: 'Lab', metaDataId: 1 }, { name: 'New', metaDataId: null }, { name: 'Newer', metaDataId: null }]);
    expect(() => unsaved.removeAllExcept('Labb')).toThrow('it has "Lab" (1), "New" (not saved), "Newer" (not saved)');
    expect(unsaved.removeAllExcept('New')).toBeNull();
    expect(unsaved.getConnectorNames()).toEqual(['New']);
  });

  it('quotes no more than the start of a target, which can be a whole message', () => {
    expect(() => ds.removeAllExcept('x'.repeat(5_000))).toThrow(`has no destination "${'x'.repeat(100)}... (4900 more characters)"; it has`);
  });

  it('knows a destination that is switched off, and never sends to it', () => {
    const partly = new DestinationSet([{ name: 'Lab', metaDataId: 1 }, { name: 'Old', metaDataId: 2, enabled: false }]);
    expect(partly.add('Old')).toBeNull();
    expect(partly.getConnectorNames()).toEqual(['Lab']);
    expect(partly.contains('Old')).toBe(false);
    expect(partly.removeAllExcept('Old')).toBeNull();
    expect(partly.getConnectorNames()).toEqual([]);
  });

  it('contains takes a metaDataId', () => {
    ds.remove('Lab');
    expect(ds.contains(1)).toBe(false);
    expect(ds.contains(2)).toBe(true);
  });

  it('removeAll clears all destinations', () => {
    ds.removeAll();
    expect(ds.contains('Lab')).toBe(false);
    expect(ds.contains('Pharmacy')).toBe(false);
    expect(ds.getConnectorNames()).toHaveLength(0);
    expect(ds.getActiveMetaDataIds().size).toBe(0);
  });

  it('remove removes a single destination', () => {
    ds.remove('Pharmacy');
    expect(ds.contains('Lab')).toBe(true);
    expect(ds.contains('Pharmacy')).toBe(false);
    expect(ds.contains('Billing')).toBe(true);
  });

  it('removeAllExcept keeps only the named destination', () => {
    ds.removeAllExcept('Lab');
    expect(ds.contains('Lab')).toBe(true);
    expect(ds.contains('Pharmacy')).toBe(false);
    expect(ds.contains('Billing')).toBe(false);
    expect(ds.getConnectorNames()).toEqual(['Lab']);
  });

  it('add re-adds a previously removed destination', () => {
    ds.remove('Lab');
    expect(ds.contains('Lab')).toBe(false);
    ds.add('Lab');
    expect(ds.contains('Lab')).toBe(true);
  });

  it('add ignores unknown connector names', () => {
    ds.add('Unknown');
    expect(ds.contains('Unknown')).toBe(false);
    expect(ds.getConnectorNames()).toHaveLength(3);
  });

  it('getConnectorNames returns active names', () => {
    ds.remove('Billing');
    const names = ds.getConnectorNames();
    expect(names).toContain('Lab');
    expect(names).toContain('Pharmacy');
    expect(names).not.toContain('Billing');
  });

  it('getActiveMetaDataIds returns correct IDs', () => {
    ds.remove('Pharmacy');
    const ids = ds.getActiveMetaDataIds();
    expect(ids.has(1)).toBe(true);
    expect(ids.has(2)).toBe(false);
    expect(ids.has(3)).toBe(true);
  });
});

describe('createDestinationSetProxy', () => {
  it('proxy remove removes destination from underlying set', () => {
    const ds = new DestinationSet(DESTINATIONS);
    const proxy = createDestinationSetProxy(ds) as {
      remove: (name: string) => void;
      contains: (name: string) => boolean;
    };

    proxy.remove('Lab');
    expect(proxy.contains('Lab')).toBe(false);
    expect(ds.contains('Lab')).toBe(false);
  });

  it('proxy removeAll clears all destinations', () => {
    const ds = new DestinationSet(DESTINATIONS);
    const proxy = createDestinationSetProxy(ds) as {
      removeAll: () => void;
      getConnectorNames: () => ReadonlyArray<string>;
    };

    proxy.removeAll();
    expect(proxy.getConnectorNames()).toHaveLength(0);
  });

  it('proxy removeAllExcept keeps only named destination', () => {
    const ds = new DestinationSet(DESTINATIONS);
    const proxy = createDestinationSetProxy(ds) as {
      removeAllExcept: (name: string) => void;
      getConnectorNames: () => ReadonlyArray<string>;
    };

    proxy.removeAllExcept('Pharmacy');
    expect(proxy.getConnectorNames()).toEqual(['Pharmacy']);
  });
});
