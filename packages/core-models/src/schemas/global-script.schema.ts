import { z } from 'zod/v4';
import { scriptLanguageSchema } from './script-language.schema.js';

/** 0: a script that was never saved. */
const scriptRevision = z.number().int().nonnegative();

const SCRIPTS = ['deploy', 'undeploy', 'preprocessor', 'postprocessor'] as const;

export const updateGlobalScriptsSchema = z.object({
  deploy: z.string().optional(),
  undeploy: z.string().optional(),
  preprocessor: z.string().optional(),
  postprocessor: z.string().optional(),
  /** A script left out keeps its language. */
  languages: z.object({
    deploy: scriptLanguageSchema.optional(),
    undeploy: scriptLanguageSchema.optional(),
    preprocessor: scriptLanguageSchema.optional(),
    postprocessor: scriptLanguageSchema.optional(),
  }).optional(),
  /** What each script had when it was read. Needed for every script the update changes. */
  revisions: z.object({
    deploy: scriptRevision.optional(),
    undeploy: scriptRevision.optional(),
    preprocessor: scriptRevision.optional(),
    postprocessor: scriptRevision.optional(),
  }).optional(),
}).superRefine((input, ctx) => {
  for (const script of SCRIPTS) {
    const changes = input[script] !== undefined || input.languages?.[script] !== undefined;
    if (changes && input.revisions?.[script] === undefined) {
      ctx.addIssue({ code: 'custom', path: ['revisions', script], message: `give the revision of the ${script} script, which this changes` });
    }
  }
});

export type UpdateGlobalScriptsInput = z.infer<typeof updateGlobalScriptsSchema>;
