import { isPlainObject } from '@galvanigraph/core-util';
import { z } from 'zod/v4';
import { refuse } from './refuse.js';
import { extensionOf, FORMAT_VERSION } from './script-files.js';
import type { ExportedFile } from './tar.js';
import { firstUnknown } from './unknown-field.js';

export type Json = Readonly<Record<string, unknown>>;

/** What a person or a system leaves in a folder, and no export writes. */
const IGNORED = /(?:^|\/)(?:\.[^/]*|thumbs\.db|desktop\.ini|[^/]*\.md)$/i;

/** Not the line between the two sides: seven `=` also underline a heading in a comment. */
const CONFLICT_MARK = /^(?:<{7}|>{7}) /m;

interface Folder {
  readonly path: string;
  readonly files: ReadonlyMap<string, string>;
}

/** Changes the objects of a list. What is no list, or no object, stays for the schema to refuse. */
export function each(list: unknown, change: (item: Json, index: number) => Json): unknown {
  return Array.isArray(list) ? list.map((item: unknown, i) => (isPlainObject(item) ? change(item, i) : item)) : list;
}

/** `path`: of the JSON that `input` came from. */
export function parsedAs<T>(schema: z.ZodType<T>, path: string, input: Json): T {
  const parsed = schema.safeParse(input);
  if (!parsed.success) throw refuse(`${path} cannot be used: ${z.prettifyError(parsed.error)}`, { cause: parsed.error });
  const unknown = firstUnknown(input, parsed.data);
  if (unknown !== null) throw refuse(`${path} has the field ${unknown}, which this server does not know`);
  return parsed.data;
}

/** `what`: what each value is, such as `channel id`. */
export function assertOnce(values: ReadonlyArray<readonly [value: string, where: string]>, what: string): void {
  const seen = new Map<string, string>();
  for (const [value, where] of values) {
    const other = seen.get(value);
    if (other !== undefined) throw refuse(`${other} and ${where} have the same ${what}, ${value}. After a rename, delete the old folder; for a copy, give it a new one`);
    seen.set(value, where);
  }
}

/** `root`'s folders with their files by the path in the folder. */
export function foldersOf(root: string, files: readonly ExportedFile[]): readonly Folder[] {
  const folders = new Map<string, Map<string, string>>();
  for (const { path, text } of files) {
    if (IGNORED.test(path)) continue;
    const slash = path.indexOf('/');
    if (slash < 0) throw refuse(`${root}/${path} is in no folder of its own, so nothing reads it`);
    const folder = path.slice(0, slash);
    folders.set(folder, (folders.get(folder) ?? new Map<string, string>()).set(path.slice(slash + 1), text));
  }
  return [...folders].map(([path, inFolder]) => ({ path: `${root}/${path}`, files: inFolder }));
}

/** The scripts and test cases of a folder, and which of its files nothing has asked for. */
export class ScriptReader {
  readonly #unread: Set<string>;

  constructor(private readonly folder: Folder, jsonName: string) {
    this.#unread = new Set([...folder.files.keys()].filter((path) => path !== jsonName));
  }

  /** The text for a script's place in the JSON. One without a file has what is there. */
  text(value: unknown, language: unknown): unknown {
    if (!isPlainObject(value) || typeof value['file'] !== 'string') return value;
    const path = value['file'];
    const { name, text } = this.#read(path);
    const extension = extensionOf(language);
    if (!path.endsWith(extension)) throw refuse(`the JSON says that ${name} is ${String(language)}, whose files end with ${extension}`);
    if (CONFLICT_MARK.test(text)) throw refuse(`${name} has the marks of a merge conflict`);
    return text.replace(/\r?\n$/, '');
  }

  /** A part of the JSON that has a file of its own, or stands in its place. */
  part<T>(value: Json, schema: z.ZodType<T>): T {
    const path = value['file'];
    if (typeof path !== 'string') return parsedAs(schema, `a part of the JSON of ${this.folder.path}`, value);
    const { name, text } = this.#read(path);
    return parsedAs(schema, name, parseObject(name, text));
  }

  #read(path: string): { readonly name: string; readonly text: string } {
    const name = `${this.folder.path}/${path}`;
    const text = this.folder.files.get(path);
    if (text === undefined) throw refuse(`${name} is named in the JSON, and is not in the archive`);
    this.#unread.delete(path);
    return { name, text };
  }

  assertAllRead(): void {
    const [path] = this.#unread;
    if (path !== undefined) throw refuse(`nothing in ${this.folder.path} names the file ${path}, so a change in it would do nothing`);
  }
}

/** For `JSON.parse`: a list of lines as the text that it was, and an object that only looks like one as itself (D-622). */
function joinLines(_key: string, value: unknown): unknown {
  if (!isPlainObject(value)) return value;
  const [only, ...others] = Object.keys(value);
  if (only === undefined || others.length > 0) return value;
  if (/^=+lines$/.test(only)) return { [only.slice(1)]: value[only] };
  const lines = value['lines'];
  return Array.isArray(lines) && lines.every((line) => typeof line === 'string') ? lines.join('') : value;
}

/** Some editors put one at the start of a file that they save. */
const BYTE_ORDER_MARK = String.fromCharCode(0xfeff);

function parse(name: string, text: string): unknown {
  try {
    return JSON.parse(text.startsWith(BYTE_ORDER_MARK) ? text.slice(1) : text, joinLines);
  } catch (err) {
    throw refuse(`${name} is not JSON${CONFLICT_MARK.test(text) ? ': it has the marks of a merge conflict' : ''}`, { cause: err });
  }
}

function parseObject(name: string, text: string): Json {
  const json = parse(name, text);
  if (!isPlainObject(json)) throw refuse(`${name} is not an object`);
  return json;
}

/** The JSON of a folder. `withScripts` puts the scripts in their places, and has to ask for each. */
export function readFolder(folder: Folder, jsonName: string, withScripts: (json: Json, scripts: ScriptReader) => Json): Json {
  const text = folder.files.get(jsonName);
  if (text === undefined) throw refuse(`${folder.path} has no ${jsonName}`);
  const name = `${folder.path}/${jsonName}`;
  const json = parseObject(name, text);
  const { formatVersion, ...settings } = json;
  if (formatVersion !== FORMAT_VERSION) throw refuse(`${name} has the formatVersion ${JSON.stringify(formatVersion)}, and this server reads ${String(FORMAT_VERSION)}`);
  const scripts = new ScriptReader(folder, jsonName);
  const read = withScripts(settings, scripts);
  scripts.assertAllRead();
  return read;
}
