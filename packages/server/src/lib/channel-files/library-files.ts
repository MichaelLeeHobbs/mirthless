// A code template library as files for Git (D-622): `library.json`, and one file per template.

import type { CodeTemplateLanguage } from '@galvanigraph/core-models';
import { byText } from './by-text.js';
import { FORMAT_VERSION } from './channel-files.js';
import { fileNamesOf, folderNameOf } from './file-names.js';
import { ScriptFiles } from './script-files.js';
import type { ExportedFile } from './tar.js';

export interface LibraryToExport {
  readonly id: string;
  readonly name: string;
  readonly description: string | null;
  /** null: every channel. */
  readonly channelIds: readonly string[] | null;
  readonly templates: ReadonlyArray<{
    readonly id: string;
    readonly name: string;
    readonly description: string | null;
    readonly type: string;
    readonly language: CodeTemplateLanguage;
    readonly code: string;
    readonly contexts: readonly string[];
  }>;
}

export function libraryFiles({ id, name, description, channelIds, templates }: LibraryToExport): readonly ExportedFile[] {
  const files = new ScriptFiles();
  const names = fileNamesOf(templates.map((t) => ({ name: t.name, key: t.id })), 'template');
  const json = {
    formatVersion: FORMAT_VERSION, id, name, description,
    channelIds: channelIds === null ? null : [...channelIds].sort(),
    templates: byText(templates.map((t, i) => ({
      id: t.id, name: t.name, description: t.description, type: t.type, language: t.language,
      contexts: [...t.contexts].sort(), code: files.put(names[i] ?? 'template', t.language, t.code),
    })), (t) => `${t.name}\0${t.id}`),
  };
  return files.in(`libraries/${folderNameOf(name, id, 'library')}`, 'library.json', json);
}
