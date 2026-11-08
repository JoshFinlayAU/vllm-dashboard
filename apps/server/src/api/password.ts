import { argon2, randomBytes, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

const derive = promisify(argon2);

// OWASP's argon2id baseline.
const DEFAULT_MEMORY_KIB = 19456;
const DEFAULT_PASSES = 2;
const DEFAULT_PARALLELISM = 1;
const SALT_BYTES = 16;
const TAG_BYTES = 32;
const PHC = /^\$argon2id\$v=19\$m=(\d+),t=(\d+),p=(\d+)\$([A-Za-z0-9+/]+)\$([A-Za-z0-9+/]+)$/;

const MIN_PASSWORD_LENGTH = 16;

// The login faces the internet, where only the password's length stands between it and guessing.
export function passwordProblem(password: string): string | null {
  return password.length < MIN_PASSWORD_LENGTH
    ? `Use at least ${MIN_PASSWORD_LENGTH} characters, ideally from: openssl rand -base64 24`
    : null;
}

// Only checks the cost, and says nothing about the password behind it.
export function hashMeetsMinimumCost(phc: string): boolean {
  const match = PHC.exec(phc);
  return (
    match !== null && Number(match[1]) >= DEFAULT_MEMORY_KIB && Number(match[2]) >= DEFAULT_PASSES
  );
}

export async function hashPassword(password: string): Promise<string> {
  const nonce = randomBytes(SALT_BYTES);
  const tag = await derive('argon2id', {
    message: password,
    nonce,
    memory: DEFAULT_MEMORY_KIB,
    passes: DEFAULT_PASSES,
    parallelism: DEFAULT_PARALLELISM,
    tagLength: TAG_BYTES,
  });
  const encode = (value: Buffer) => value.toString('base64').replace(/=+$/, '');
  return `$argon2id$v=19$m=${DEFAULT_MEMORY_KIB},t=${DEFAULT_PASSES},p=${DEFAULT_PARALLELISM}$${encode(nonce)}$${encode(tag)}`;
}

// A hash that cannot be parsed or computed fails closed.
export async function verifyPassword(password: string, phc: string): Promise<boolean> {
  const match = PHC.exec(phc);
  if (!match) return false;
  const [, memory, passes, parallelism, salt, expected] = match;
  const expectedTag = Buffer.from(expected!, 'base64');
  try {
    const tag = await derive('argon2id', {
      message: password,
      nonce: Buffer.from(salt!, 'base64'),
      memory: Number(memory),
      passes: Number(passes),
      parallelism: Number(parallelism),
      tagLength: expectedTag.length,
    });
    return timingSafeEqual(tag, expectedTag);
  } catch {
    return false;
  }
}
