import type { z } from 'zod';
import { badRequest } from './errors.js';

/** Valide une entrée ; lève `INVALID_INPUT` avec les noms des champs fautifs (jamais leurs valeurs). */
export function parse<S extends z.ZodType>(schema: S, input: unknown): z.infer<S> {
  const result = schema.safeParse(input);
  if (!result.success) {
    throw badRequest('INVALID_INPUT', {
      fields: [...new Set(result.error.issues.map((issue) => issue.path.join('.')))],
    });
  }
  return result.data;
}
