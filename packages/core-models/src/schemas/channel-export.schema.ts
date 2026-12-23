import { z } from 'zod/v4';
import { exportedLanguageSchema as exportLanguage } from './script-language.schema.js';
import { channelPropertiesSchema, sourceConnectorTypeSchema, destinationConnectorTypeSchema, repeatedColumnIndex } from './channel.schema.js';
import { partKeySchema } from './filter.schema.js';
import { idSchema } from './id.schema.js';
import { textReplacementSchema } from './transformer.schema.js';

// Script languages and response transformers are optional so files exported
// before they were included still import (as JavaScript, with no response transformer).

const channelExportFilterRuleSchema = z.object({
  key: partKeySchema.optional(),
  enabled: z.boolean(),
  name: z.string().nullable(),
  operator: z.string(),
  type: z.string(),
  script: z.string().nullable(),
  language: exportLanguage,
  field: z.string().nullable(),
  condition: z.string().nullable(),
  values: z.array(z.string()).nullable(),
});

/**
 * Which connector a filter or transformer belongs to. `metaDataId` names the
 * destination (null or absent: the source); import resolves it to the new
 * connector row. `connectorId` is the exporting server's row id, which does not
 * exist on the importing server; a file with only that cannot be imported.
 */
const connectorRef = {
  connectorId: z.string().nullable(),
  metaDataId: z.number().int().positive().nullable().optional(),
};

const channelExportFilterSchema = z.object({
  ...connectorRef,
  rules: z.array(channelExportFilterRuleSchema),
});

const channelExportTransformerStepSchema = z.object({
  key: partKeySchema.optional(),
  enabled: z.boolean(),
  name: z.string().nullable(),
  type: z.string(),
  script: z.string().nullable(),
  language: exportLanguage,
  sourceField: z.string().nullable(),
  targetField: z.string().nullable(),
  defaultValue: z.string().nullable(),
  // Absent in files exported before Mapper steps ran.
  targetMap: z.string().nullish(),
  replacements: z.array(textReplacementSchema).nullish(),
});

const channelExportTransformerSchema = z.object({
  ...connectorRef,
  inboundDataType: z.string(),
  outboundDataType: z.string(),
  inboundProperties: z.record(z.string(), z.unknown()),
  outboundProperties: z.record(z.string(), z.unknown()),
  inboundTemplate: z.string().nullable(),
  outboundTemplate: z.string().nullable(),
  steps: z.array(channelExportTransformerStepSchema),
});

const channelExportDestinationSchema = z.object({
  /** Which destination it is, wherever the channel goes. Absent in files exported before #395. */
  id: idSchema.optional(),
  metaDataId: z.number(),
  name: z.string(),
  enabled: z.boolean(),
  // Direction is checked per channel by the import service, so one bad channel
  // is reported instead of refusing a whole backup.
  connectorType: z.string(),
  properties: z.record(z.string(), z.unknown()),
  queueMode: z.string(),
  retryCount: z.number(),
  retryIntervalMs: z.number(),
  rotateQueue: z.boolean(),
  queueThreadCount: z.number(),
  waitForPrevious: z.boolean(),
  responseTransformer: z.string().nullish(),
  responseTransformerLanguage: exportLanguage,
});

const channelExportScriptSchema = z.object({
  scriptType: z.string(),
  script: z.string(),
  language: exportLanguage,
});

const channelExportMetadataColumnSchema = z.object({
  name: z.string(),
  dataType: z.string(),
  mappingExpression: z.string().nullable(),
});

export const channelExportEntrySchema = z.object({
  id: idSchema,
  name: z.string(),
  description: z.string().nullable(),
  enabled: z.boolean(),
  revision: z.number(),
  inboundDataType: z.string(),
  outboundDataType: z.string(),
  sourceConnectorType: z.string(),
  sourceConnectorProperties: z.record(z.string(), z.unknown()),
  responseMode: z.string(),
  responseConnectorName: z.string().nullable(),
  initialState: z.string(),
  messageStorageMode: z.string(),
  encryptData: z.boolean(),
  removeContentOnCompletion: z.boolean(),
  removeAttachmentsOnCompletion: z.boolean(),
  pruningEnabled: z.boolean(),
  pruningMaxAgeDays: channelPropertiesSchema.shape.pruningMaxAgeDays.unwrap(),
  pruningArchiveEnabled: z.boolean(),
  /** The channel API's bound without its default. Absent in files exported before #334. */
  scriptTimeoutSeconds: channelPropertiesSchema.shape.scriptTimeoutSeconds.unwrap().optional(),
  /** The number the next destination gets, so that a server made from the file gives out none that was retired (D-348). */
  nextMetaDataId: z.number().optional(),
  scripts: z.array(channelExportScriptSchema),
  destinations: z.array(channelExportDestinationSchema),
  metadataColumns: z.array(channelExportMetadataColumnSchema),
  filters: z.array(channelExportFilterSchema),
  transformers: z.array(channelExportTransformerSchema),
  /** Left out, an import keeps the cases that are stored. The import checks each with `importedTestCaseSchema`, so one that it cannot read does not stop the channel. */
  testCases: z.array(z.unknown()).optional(),
});

export const channelExportSchema = z.object({
  version: z.literal(1),
  exportedAt: z.string(),
  channels: z.array(channelExportEntrySchema),
});

export type ChannelExport = z.infer<typeof channelExportSchema>;
export type ChannelExportEntry = z.infer<typeof channelExportEntrySchema>;

const COLLISION_MODE = {
  SKIP: 'SKIP',
  OVERWRITE: 'OVERWRITE',
  CREATE_NEW: 'CREATE_NEW',
} as const;
type CollisionMode = typeof COLLISION_MODE[keyof typeof COLLISION_MODE];

export { COLLISION_MODE };
export type { CollisionMode };

/**
 * Import writes channels straight to the database, so it checks what the
 * channel API checks; messages name the channel so a client can find it in a
 * large file. The export and backup schemas keep plain strings, so a channel
 * saved before this check still exports and a backup holding one still restores.
 */
function checkImportConnectorTypes(channel: z.infer<typeof channelExportEntrySchema>, ctx: z.RefinementCtx): void {
  if (!sourceConnectorTypeSchema.safeParse(channel.sourceConnectorType).success) {
    ctx.addIssue({
      code: 'custom',
      path: ['sourceConnectorType'],
      message: `Channel "${channel.name}": ${channel.sourceConnectorType} cannot be a source connector`,
    });
  }
  channel.destinations.forEach((dest, i) => {
    if (destinationConnectorTypeSchema.safeParse(dest.connectorType).success) return;
    ctx.addIssue({
      code: 'custom',
      path: ['destinations', i, 'connectorType'],
      message: `Channel "${channel.name}", destination "${dest.name}": ${dest.connectorType} cannot be a destination connector`,
    });
  });
}

function checkImportColumnNames(channel: z.infer<typeof channelExportEntrySchema>, ctx: z.RefinementCtx): void {
  const i = repeatedColumnIndex(channel.metadataColumns);
  if (i < 0) return;
  ctx.addIssue({
    code: 'custom',
    path: ['metadataColumns', i, 'name'],
    message: `Channel "${channel.name}": two metadata columns are named "${channel.metadataColumns[i]!.name}"`,
  });
}

/** Strict, or a misspelt `dryRun` would import. */
export const channelImportSchema = z.strictObject({
  version: z.literal(1),
  exportedAt: z.string(),
  channels: z.array(channelExportEntrySchema.superRefine(checkImportConnectorTypes).superRefine(checkImportColumnNames)),
  collisionMode: z.enum(['SKIP', 'OVERWRITE', 'CREATE_NEW']),
  /** The group new channels join; see GrantService.placeNewChannel (D-310). */
  groupId: idSchema.optional(),
  /** Tells what the import would do, and writes nothing. */
  dryRun: z.boolean().default(false),
});

export type ChannelImportInput = z.infer<typeof channelImportSchema>;

/** For files (D-622), whose archive is the body of the request. */
export const channelFilesImportQuerySchema = z.strictObject({
  ...channelImportSchema.pick({ collisionMode: true, groupId: true }).shape,
  dryRun: z.stringbool().default(false),
});

export type ChannelFilesImportQuery = z.infer<typeof channelFilesImportQuerySchema>;

/** A file of an export for Git (D-622) that an import would change. Null: there is none on that side. */
export interface ChangedFile {
  /** In the folder of the channel or the library. */
  readonly path: string;
  readonly before: string | null;
  readonly after: string | null;
}

export interface ImportPreview {
  /** What was to be created or replaced, and would be different afterwards. */
  readonly changes: ReadonlyArray<{ readonly id: string; readonly name: string; readonly files: readonly ChangedFile[] }>;
  /** What is here and not in the file. An import leaves it alone. */
  readonly onlyHere: ReadonlyArray<{ readonly id: string; readonly name: string }>;
}

export interface ImportResult {
  readonly created: number;
  readonly updated: number;
  readonly skipped: number;
  readonly errors: readonly string[];
  /** What the importer has to know of channels that were imported, and each test case that was left out. A channel can have several. */
  readonly notices: readonly string[];
  /** Of a dry run only: nothing of what the rest of the result says was done. */
  readonly preview?: ImportPreview;
}
