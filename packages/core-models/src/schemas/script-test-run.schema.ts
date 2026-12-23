// Runs one script against a sample message with no side effects (the engine's script-test-run.ts).

import { z } from 'zod/v4';
import { codeTemplateContextSchema } from './code-template.schema.js';
import { idSchema } from './id.schema.js';

export const SCRIPT_TEST_KINDS = ['filter', 'transformer', 'script'] as const;

const dataTypeSchema = z.enum(['RAW', 'HL7V2', 'HL7V3', 'XML', 'JSON', 'DICOM', 'DELIMITED', 'FHIR', 'X12']);

export const scriptTestRunSchema = z.object({
  // Script, sample and outbound template together stay under the API's 1 MB JSON body limit.
  script: z.string().max(256 * 1024),
  /** filter: a filter rule; transformer: a transformer step; script: any other script. */
  kind: z.enum(SCRIPT_TEST_KINDS),
  /** Not stored or logged: it can hold PHI. */
  sample: z.string().max(512 * 1024),
  /** Omit for a script that runs without a message. */
  dataType: dataTypeSchema.optional(),
  /** Decides the templates the script can call. */
  templateContext: codeTemplateContextSchema.optional(),
  /** True for source filters and transformers, which see destinationSet. */
  destinationSet: z.boolean().default(false),
  /** As the editor has them, so that a script can route to one that is not saved, which has no number yet. The stored ones when left out. */
  destinations: z.array(z.object({ name: z.string(), metaDataId: z.number().int().nullable(), enabled: z.boolean() })).optional(),
  /** The channel being edited: scopes templates and sets the timeout. */
  channelId: idSchema.optional(),
  /** As the editor has them, read for the data type as deploy reads them: the source transformer's inbound properties, or the outbound ones of the template that made the message. */
  dataTypeProperties: z.record(z.string(), z.unknown()).optional(),
  /** Of the transformer being edited, which the script then fills as `tmp` (D-521). */
  outboundTemplate: z.object({
    content: z.string().max(128 * 1024),
    dataType: dataTypeSchema,
    properties: z.record(z.string(), z.unknown()).default({}),
  }).optional(),
});

export type ScriptTestRunInput = z.infer<typeof scriptTestRunSchema>;

/** A failing script is an outcome, not a request error. */
export interface ScriptTestResult {
  /** filter: accepted/filtered; transformer and script: completed; any failure: error. */
  readonly outcome: 'accepted' | 'filtered' | 'completed' | 'error';
  /** The message after a transformer or script, serialized as the pipeline would. */
  readonly output: string | null;
  /** As text; null when the script returned nothing. */
  readonly returned: string | null;
  readonly logs: ReadonlyArray<{ readonly level: string; readonly message: string }>;
  /** Map entries the script set, by map name. */
  readonly maps: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  /** Destinations the message would still go to (source scripts only). */
  readonly destinations: readonly string[] | null;
  /** Calls that would have had side effects and were not performed. */
  readonly skipped: readonly string[];
  readonly error: string | null;
  readonly durationMs: number;
}
