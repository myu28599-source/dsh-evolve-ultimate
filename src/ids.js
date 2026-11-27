/** Sortable, collision-resistant ids: time prefix + randomness (ULID-ish, no deps). */
import { randomBytes } from 'node:crypto';

const CROCKFORD = '0123456789abcdefghjkmnpqrstvwxyz';

function timePart(now, length) {
  let value = Math.max(0, Math.trunc(now));
  let out = '';
  while (value > 0) {
    out = CROCKFORD[value % 32] + out;
    value = Math.floor(value / 32);
  }
  return out.padStart(length, '0').slice(-length);
}

function randomPart(length) {
  const bytes = randomBytes(length);
  let out = '';
  for (let i = 0; i < length; i += 1) out += CROCKFORD[bytes[i] % 32];
  return out;
}

export function newId(prefix, now = Date.now()) {
  return `${prefix}_${timePart(now, 8)}${randomPart(12)}`;
}
