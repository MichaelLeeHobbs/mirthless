import { describe, expect, it } from 'vitest';
import { changedFiles } from '../changed-files.js';

const files = (folder: string, texts: Readonly<Record<string, string>>): ReadonlyArray<{ path: string; text: string }> =>
  Object.entries(texts).map(([path, text]) => ({ path: `channels/${folder}/${path}`, text }));

describe('the files that a change makes different', () => {
  it('gives those that differ, are new or are gone, by path', () => {
    expect(changedFiles(
      files('adt-1', { 'channel.json': '{}', 'source/gone.js': 'a', 'source/filter/same.js': 'b', 'source/changed.js': 'c' }),
      files('adt-1', { 'source/new.js': 'd', 'source/changed.js': 'C', 'channel.json': '{}', 'source/filter/same.js': 'b' }),
    )).toEqual([
      { path: 'source/changed.js', before: 'c', after: 'C' },
      { path: 'source/gone.js', before: 'a', after: null },
      { path: 'source/new.js', before: null, after: 'd' },
    ]);
  });

  it('takes a folder that a new name moves for the same folder', () => {
    expect(changedFiles(files('adt-1', { 'channel.json': '{"name":"ADT"}', 'x.js': 'x' }), files('orders-1', { 'channel.json': '{"name":"Orders"}', 'x.js': 'x' })))
      .toEqual([{ path: 'channel.json', before: '{"name":"ADT"}', after: '{"name":"Orders"}' }]);
  });
});
