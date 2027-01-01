import { z } from 'zod';

// Models often leave a key out instead of writing null. That must not cost a second call.
export const textOrNull = z.string().nullish().transform((value) => value ?? null);
export const takaOrNull = z.number().nonnegative().nullish()
  .transform((value) => (value == null ? null : Math.round(value)));
export const textList = z.array(z.string()).nullish().transform((value) => value ?? []);
