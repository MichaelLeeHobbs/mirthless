import { stableJson } from './stable-json.js';
import type { ExportedFile } from './tar.js';

/** What stands in the JSON for a script or a test case that has a file: its path in the folder of the JSON. */
export interface FileRef {
  readonly file: string;
}

const EXTENSION: ReadonlyMap<string | undefined, string> = new Map([['JAVASCRIPT', '.js'], ['TYPESCRIPT', '.ts'], ['SQL', '.sql']]);

/**
 * One line end more than the script has, which an import takes off, so that an editor that ends
 * each file with one changes nothing. After a bare CR it must be CRLF: a LF there would make one
 * line end of the two.
 */
function withLineEnd(text: string): string {
  return text + (text.includes('\r\n') || text.endsWith('\r') ? '\r\n' : '\n');
}

export class ScriptFiles {
  readonly #paths = new Set<string>();
  readonly #files: ExportedFile[] = [];

  /** Without a text there is nothing to put in a file, and it stays in the JSON. */
  put<T extends string | null | undefined>(path: string, language: string | undefined, text: T): T | FileRef {
    if (!text) return text;
    const file = this.#free(path, EXTENSION.get(language) ?? '.js');
    this.#files.push({ path: file, text: withLineEnd(text) });
    return { file };
  }

  /** Read back with the rules of the JSON that names it. */
  putJson(path: string, value: object): FileRef {
    const file = this.#free(path, '.json');
    this.#files.push({ path: file, text: stableJson(value) });
    return { file };
  }

  /** The JSON that names these files, and the files, in one folder. */
  in(folder: string, jsonName: string, json: object): readonly ExportedFile[] {
    return [{ path: jsonName, text: stableJson(json) }, ...this.#files].map((f) => ({ ...f, path: `${folder}/${f.path}` }));
  }

  #free(path: string, extension: string): string {
    let file = path + extension;
    for (let n = 2; this.#paths.has(file); n++) file = `${path}-${String(n)}${extension}`;
    this.#paths.add(file);
    return file;
  }
}
