import { useQuery, type UseQueryResult } from '@tanstack/react-query';
import type { MirthImportAnswer, MirthImportInput, MirthImportReport } from '@galvanigraph/core-models';
import { api } from '../api/client.js';
import { changeError } from '../lib/lost-answer.js';

export interface MirthFile {
  /** One for each time a file is picked, so that a file changed on disk and picked again is read again. */
  readonly pick: number;
  readonly xml: string;
}

/** The dialog's words for what the Mirth route calls RENAME. */
export type CollisionMode = 'SKIP' | 'OVERWRITE' | 'CREATE_NEW';

type MirthImportChoices = Pick<MirthImportInput, 'dryRun' | 'groupId'> & { readonly collisionMode: CollisionMode };

/** Without the channels themselves, which the answer has too, with the passwords of their connectors. */
export async function importMirthFile(xml: string, { collisionMode, ...choices }: MirthImportChoices): Promise<MirthImportAnswer> {
  const response = await api.post<MirthImportAnswer>('/channels/import/mirth', { xml, collisionMode: collisionMode === 'CREATE_NEW' ? 'RENAME' : collisionMode, ...choices });
  if (!response.success) throw changeError(response.error);
  const { convertResult: { reports, general }, importResult, codeTemplates } = response.data;
  return { convertResult: { reports, general }, importResult, codeTemplates };
}

/** What an import of the file would make, by channel. Imports nothing. */
export function useMirthPreview(file: MirthFile | null, collisionMode: CollisionMode): UseQueryResult<MirthImportReport> {
  return useQuery({
    queryKey: ['mirth-preview', file?.pick, collisionMode],
    queryFn: async () => (await importMirthFile(file?.xml ?? '', { collisionMode, dryRun: true })).convertResult,
    enabled: file !== null,
    staleTime: Infinity,
    gcTime: 0,
    retry: false,
  });
}
