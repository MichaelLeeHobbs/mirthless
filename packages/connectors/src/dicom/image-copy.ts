import * as path from 'node:path';
import { moveWithoutReplacing, NameTakenError } from '../file/file-move.js';

/** So that a daily test image with one UID can be moved for years. */
const MAX_MOVED_COPIES = 10_000;

/** The number of a copy. A UID holds no underscore. */
const COPY_NUMBER = /_([2-9]|[1-9]\d+)$/;

/** `<uid>.dcm` for the first copy of an image, then `<uid>_2.dcm`, `<uid>_3.dcm`. */
export function copyName(fileName: string, copy: number): string {
  const { name, ext } = path.parse(fileName);
  return copy === 1 ? fileName : `${name}_${String(copy)}${ext}`;
}

/** Moves an image under its own name, or the next free one. The number it got, or null when it kept its own. */
export async function moveToFreeName(file: string, directory: string): Promise<number | null> {
  const { name, ext } = path.parse(file);
  const own = Number(COPY_NUMBER.exec(name)?.[1] ?? 1);
  const first = `${name.replace(COPY_NUMBER, '')}${ext}`;
  for (let copy = own; copy < own + MAX_MOVED_COPIES; copy++) {
    try {
      await moveWithoutReplacing(file, path.join(directory, copyName(first, copy)));
      return copy === own ? null : copy;
    } catch (err) {
      if (!(err instanceof NameTakenError)) throw err;
    }
  }
  throw new Error(`${String(MAX_MOVED_COPIES)} copies of this image are already in the directory it is moved to`);
}
