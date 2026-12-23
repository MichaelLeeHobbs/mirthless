import { describe, expect, it } from 'vitest';
import { isAnySegment, listAt, objectAt, placeNotes, placeOf, type Place } from '../place.js';
import type { Step } from '../values.js';

function at(steps: readonly Step[], base = 'msg', root: readonly string[] = []): Place {
  const place = placeOf({ base, root, steps });
  if (place === null) throw new Error('no place');
  return place;
}

describe('a place in an HL7 message', () => {
  it.each<[string, readonly Step[], string]>([
    ['a component', ['PID', 'PID.5', 'PID.5.1'], 'msg PID.5.1'],
    ['a subcomponent', ['PID', 'PID.3', 'PID.3.4', 'PID.3.4.2'], 'msg PID.3.4.2'],
    ['indexes, which count from 1 here', ['OBX', 1, 'OBX.5', 0, 'OBX.5.1'], 'msg OBX[2].5[1].1'],
    ['the only component of a repetition', ['PID', 'PID.3', 'PID.3.1', 0], 'msg PID.3.1'],
    ['a segment that the script counts', ['OBX', { index: 'i' }, 'OBX.5', 'OBX.5.1'], "msg.segments('OBX')[i] OBX.5.1"],
    ['a repetition that the script counts', ['OBX', 1, 'OBX.5', { index: 'j' }, 'OBX.5.1'], "msg.repetitions('OBX[2].5')[j] OBX.5.1"],
    ['both', ['OBX', { index: 'i' }, 'OBX.5', { index: 'j' }, 'OBX.5.1'], "msg.segments('OBX')[i].repetitions('OBX.5')[j] OBX.5.1"],
  ])('is asked for by %s', (_name, steps, expected) => {
    const { object, path } = at(steps);
    expect(`${object} ${path}`).toBe(expected);
  });

  it('is asked of the segment or repetition that a variable holds', () => {
    expect(at(['OBX.5', 1, 'OBX.5.1'], 'obx', ['OBX'])).toMatchObject({ object: 'obx', path: 'OBX.5[2].1' });
    expect(at(['PID.3.1'], 'id', ['PID', 'PID.3'])).toMatchObject({ object: 'id', path: 'PID.3.1' });
    expect(at(['OBX.5', { index: 'j' }, 'OBX.5.1'], 'obx', ['OBX'])).toMatchObject({ object: "obx.repetitions('OBX.5')[j]", path: 'OBX.5.1' });
  });

  it.each<[string, readonly Step[]]>([
    ['another name below a segment', ['PID', 'OBX.5']],
    ['a field without its segment', ['PID.5']],
    ['no segment', ['patient']],
    ['a second first component', ['PID', 'PID.3', 'PID.3.1', 1]],
    ['two indexes', ['OBX', 1, 2]],
    ['nothing', []],
  ])('is none for %s', (_name, steps) => {
    expect(placeOf({ base: 'msg', root: [], steps })).toBeNull();
  });

  it('is any of several where the script does not say which', () => {
    expect(isAnySegment(at(['OBX', 'OBX.5', 'OBX.5.1']))).toBe(true);
    expect(isAnySegment(at(['PID', 'PID.5', 'PID.5.1']))).toBe(false);
    expect(isAnySegment(at(['OBX.5', 'OBX.5.1'], 'obx', ['OBX']))).toBe(false);
    expect(placeNotes(at(['PID', 'PID.5', 'PID.5.1']), 'several').map(({ id }) => id)).toEqual(['several']);
    expect(placeNotes(at(['MSH', 'MSH.9', 'MSH.9.1']), 'several')).toEqual([]);
    expect(placeNotes(at(['PID', 0, 'PID.5', 0, 'PID.5.1']), 'several').map(({ id }) => id)).toEqual(['absent']);
  });

  it.each<[readonly Step[], string | null, string | null]>([
    [['OBX'], "msg.segments('OBX')", null],
    [['OBX', 0], null, "msg.segments('OBX')[0]"],
    [['OBX', { index: 'i' }], null, "msg.segments('OBX')[i]"],
    [['PID', 'PID.3'], "msg.repetitions('PID.3')", null],
    [['OBX', 1, 'OBX.5', 0], null, "msg.repetitions('OBX[2].5')[0]"],
    [['OBX', 'OBX.5'], null, null],
    [['PID', 'PID.3', 'PID.3.1'], null, null],
  ])('%j is the list %s and the object %s', (steps, list, object) => {
    expect(listAt(at(steps))).toBe(list);
    expect(objectAt(at(steps))).toBe(object);
  });
});
