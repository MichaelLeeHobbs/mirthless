import { z } from 'zod/v4';
import { regexError } from '../regex-error.js';

export const regexSchema = z.string().refine((pattern) => regexError(pattern) === null, { error: 'This is not a valid regular expression' });
