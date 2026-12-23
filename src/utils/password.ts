import { argon2id, hash, verify } from 'argon2';

export function hashPassword(password: string) {
  return hash(password, {
    type: argon2id,
    memoryCost: 32 * 1024,
    timeCost: 3,
    parallelism: 1,
  });
}

export async function verifyPassword(
  passwordHash: string | null,
  password: string,
) {
  if (passwordHash === null) {
    // Keep one full Argon2 operation on the unknown-user and non-login paths.
    await hashPassword(password);
    return false;
  }
  return verify(passwordHash, password);
}
