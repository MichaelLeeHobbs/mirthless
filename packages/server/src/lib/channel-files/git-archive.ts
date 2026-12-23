import { ServiceError } from '../service-error.js';
import { toTar, type ExportedFile } from './tar.js';

/** Git must not change the line ends of a script, or an import would. */
const ATTRIBUTES = '* -text\n';

/** Throws when two channels, or two libraries, would get one folder: one of them would be lost. */
export async function gitArchive(root: 'channels' | 'libraries', files: readonly ExportedFile[]): Promise<Buffer> {
  const paths = new Set<string>();
  for (const { path } of files) {
    if (paths.has(path)) {
      throw new ServiceError('CONFLICT', `Two of them would be written to ${path}: they have the same name, and ids that start the same. Rename one, or export them one at a time`);
    }
    paths.add(path);
  }
  return toTar([{ path: `${root}/.gitattributes`, text: ATTRIBUTES }, ...files]);
}
