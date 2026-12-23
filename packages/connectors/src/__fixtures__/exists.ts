import * as fs from 'node:fs/promises';

/** Only ENOENT is "gone": Windows answers EPERM while a delete is under way, with the file still in its folder (#709). */
export async function exists(file: string): Promise<boolean> {
  try {
    await fs.access(file);
    return true;
  } catch (err) {
    return !(err instanceof Error && 'code' in err && err.code === 'ENOENT');
  }
}
