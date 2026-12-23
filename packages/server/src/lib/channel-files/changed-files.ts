import type { ChangedFile } from '@galvanigraph/core-models';
import { byText } from './by-text.js';
import type { ExportedFile } from './tar.js';

/** By the path in the folder of the channel or library: a new name renames the folder, which is no change of its files. */
function textsByPath(files: readonly ExportedFile[]): ReadonlyMap<string, string> {
  return new Map(files.map(({ path, text }) => [path.split('/').slice(2).join('/'), text]));
}

/** The files that differ. Null: there is no such file on that side. */
export function changedFiles(before: readonly ExportedFile[], after: readonly ExportedFile[]): readonly ChangedFile[] {
  const [old, now] = [textsByPath(before), textsByPath(after)];
  return byText([...new Set([...old.keys(), ...now.keys()])], (path) => path)
    .filter((path) => old.get(path) !== now.get(path))
    .map((path) => ({ path, before: old.get(path) ?? null, after: now.get(path) ?? null }));
}
