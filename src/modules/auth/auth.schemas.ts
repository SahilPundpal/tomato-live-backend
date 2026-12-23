import { z } from 'zod';

const email = z.string().trim().toLowerCase().max(254).pipe(z.email());
const password = z.string().refine((value) => {
  // Count Unicode code points, and leave all spaces in the credential intact.
  const length = Array.from(value).length;
  return length >= 8 && length <= 128 && /\S/u.test(value);
});

export const loginSchema = z.strictObject({ email, password });
export const registerSchema = loginSchema.extend({
  name: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .regex(/^\P{Cc}+$/u),
});

export type LoginInput = z.infer<typeof loginSchema>;
export type RegisterInput = z.infer<typeof registerSchema>;
