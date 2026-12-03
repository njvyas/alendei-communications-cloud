/**
 * R-2 (CTO authorisation 03-Dec-2026) — the SMPP runtime configuration document, parsed
 * strictly. Pure: the caller reads the file (`provider-runtime/smpp-runtime.module.ts`).
 *
 *   { "version": 1,
 *     "providers": [ { "providerId": "<provider uuid>", "smpp": { <SmppProfile> } } ] }
 *
 *  - Every key is checked; an unknown key anywhere is refused, so a credential or any other
 *    field cannot be slipped in (the profile carries `credentialRef`, a reference, only).
 *  - Each `smpp` object goes through `validateSmppProfile` (strict, values never echoed).
 *  - No `receipts` (signed HTTP receipt profile): the QA pilot takes delivery receipts over
 *    SMPP as informational evidence only (CTO decision R-3(b), owner decision D-6), so the
 *    adapter has no trusted receipt path and reports `SmppReceiptProfileUnavailable`.
 *  - Errors name the location and the rule, never a value: not the host, account, reference
 *    or provider id. A JSON syntax error is reported without the parser's message, which can
 *    quote the input.
 */
import { validateSmppProfile } from './profile';
import type { SmppProviderConfig } from './smpp-config';

export const SMPP_RUNTIME_CONFIG_VERSION = 1;
/** The largest document accepted, in bytes. */
export const SMPP_RUNTIME_CONFIG_MAX_BYTES = 64 * 1024;
/** The most providers one document may configure. */
export const SMPP_RUNTIME_CONFIG_MAX_PROVIDERS = 10;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export type SmppRuntimeConfigResult =
  | { readonly ok: true; readonly providers: ReadonlyMap<string, SmppProviderConfig> }
  | { readonly ok: false; readonly errors: readonly string[] };

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

function unknownKeys(value: Record<string, unknown>, allowed: readonly string[]): string[] {
  return Object.keys(value).filter((k) => !allowed.includes(k));
}

/**
 * Withholds everything from a validator message's first single quote to its last (review
 * R2-NEW-1: greedy, so an embedded quote cannot leave part of a key or value behind).
 */
function withholdQuoted(message: string): string {
  return message.replace(/'[\s\S]*'/, "'(withheld)'");
}

/** Parses and validates the document text. */
export function parseSmppRuntimeConfig(text: string): SmppRuntimeConfigResult {
  if (typeof text !== 'string' || Buffer.byteLength(text, 'utf8') > SMPP_RUNTIME_CONFIG_MAX_BYTES) {
    return {
      ok: false,
      errors: [`the document must be at most ${SMPP_RUNTIME_CONFIG_MAX_BYTES} bytes`],
    };
  }
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    return { ok: false, errors: ['the document is not valid JSON'] };
  }
  if (!isRecord(doc)) return { ok: false, errors: ['the document must be a JSON object'] };

  const errors: string[] = [];
  const extra = unknownKeys(doc, ['version', 'providers']);
  if (extra.length > 0) errors.push(`unknown top-level key(s): ${extra.length}`);
  if (doc.version !== SMPP_RUNTIME_CONFIG_VERSION) {
    errors.push(`version must be ${SMPP_RUNTIME_CONFIG_VERSION}`);
  }
  const list = doc.providers;
  if (!Array.isArray(list) || list.length === 0) {
    errors.push('providers must be a non-empty array');
    return { ok: false, errors };
  }
  if (list.length > SMPP_RUNTIME_CONFIG_MAX_PROVIDERS) {
    errors.push(`providers must have at most ${SMPP_RUNTIME_CONFIG_MAX_PROVIDERS} entries`);
    return { ok: false, errors };
  }

  const providers = new Map<string, SmppProviderConfig>();
  list.forEach((entry: unknown, index) => {
    const at = `providers[${index}]`;
    if (!isRecord(entry)) {
      errors.push(`${at} must be an object`);
      return;
    }
    const keys = unknownKeys(entry, ['providerId', 'smpp']);
    if (keys.includes('receipts')) {
      errors.push(
        `${at}.receipts is not accepted: SMPP receipts are informational evidence only (R-3(b))`,
      );
    }
    const others = keys.filter((k) => k !== 'receipts');
    if (others.length > 0) errors.push(`${at} has unknown key(s): ${others.length}`);
    const id = entry.providerId;
    if (typeof id !== 'string' || !UUID.test(id)) {
      errors.push(`${at}.providerId must be a lower-case provider UUID`);
    } else if (providers.has(id)) {
      errors.push(`${at}.providerId repeats an earlier entry`);
    }
    const validation = validateSmppProfile(entry.smpp);
    if (!validation.profile) {
      // The profile validator quotes unknown key names; a mistyped secret could be one, so
      // every quoted segment is withheld here (review R2-F2). Location and rule remain.
      for (const e of validation.errors) errors.push(`${at}.smpp: ${withholdQuoted(e)}`);
      return;
    }
    if (typeof id === 'string' && UUID.test(id) && !providers.has(id)) {
      providers.set(id, { smpp: validation.profile });
    }
  });
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, providers };
}
