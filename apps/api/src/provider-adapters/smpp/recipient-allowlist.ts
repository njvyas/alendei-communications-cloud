/**
 * R-9 Security Control — fail-closed SMPP recipient allow-list.
 *
 * Pilot / pre-production guard ensuring an SMPP adapter transmits only to explicitly
 * approved E.164 handsets unless unrestricted mode is explicitly configured.
 *
 * Security invariants:
 *   - Omitting the policy (`undefined`) or configuring an empty allow-list fails closed
 *     (refuses 100% of recipients before any socket or PDU write).
 *   - Every allow-list entry is validated strictly as canonical E.164 at configuration time.
 *   - Refusal messages never echo the candidate recipient number.
 */

const E164_CANONICAL = /^\+[1-9][0-9]{5,14}$/;
const E164_FLEXIBLE = /^\+?[1-9][0-9]{5,14}$/;

export type SmppRecipientPolicy =
  | { readonly mode: 'allowlist'; readonly recipients: readonly string[] }
  | { readonly mode: 'unrestricted' };

export type CompiledSmppRecipientPolicy =
  | { readonly mode: 'allowlist'; readonly allowed: ReadonlySet<string> }
  | { readonly mode: 'unrestricted' }
  | { readonly mode: 'closed' };

export type SmppRecipientDenialReason =
  'allowlist_unconfigured' | 'allowlist_empty' | 'recipient_invalid' | 'recipient_not_allowed';

export type SmppRecipientDecision =
  | { readonly allowed: true; readonly canonical: string }
  | { readonly allowed: false; readonly reason: SmppRecipientDenialReason };

export class SmppRecipientAllowlistError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SmppRecipientAllowlistError';
  }
}

/**
 * Normalizes a candidate E.164 phone number (`+` + 6..15 digits, no leading zero).
 * Rejects spaces, punctuation, non-ASCII characters, `00` prefixes, and malformed lengths.
 */
export function normalizeE164Recipient(raw: unknown): string | null {
  if (typeof raw !== 'string' || !E164_FLEXIBLE.test(raw)) {
    return null;
  }
  const canonical = raw.startsWith('+') ? raw : `+${raw}`;
  return E164_CANONICAL.test(canonical) ? canonical : null;
}

/**
 * Parses a comma-separated environment allow-list string strictly.
 * Throws `SmppRecipientAllowlistError` (without echoing phone numbers) if any entry is invalid.
 */
export function parseSmppRecipientAllowlistCsv(raw: string): readonly string[] {
  if (typeof raw !== 'string') {
    throw new SmppRecipientAllowlistError('SMPP recipient allow-list must be a string');
  }
  const entries = raw
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  const seen = new Set<string>();
  entries.forEach((entry, index) => {
    const canonical = normalizeE164Recipient(entry);
    if (!canonical) {
      throw new SmppRecipientAllowlistError(
        `SMPP recipient allow-list entry #${index + 1} is not a valid E.164 number`,
      );
    }
    seen.add(canonical);
  });
  return Object.freeze([...seen]);
}

/** Validates and freezes a recipient policy at adapter startup (fail closed on missing policy). */
export function compileSmppRecipientPolicy(
  policy: SmppRecipientPolicy | undefined,
): CompiledSmppRecipientPolicy {
  if (policy === undefined) {
    return Object.freeze({ mode: 'closed' });
  }
  if (policy.mode === 'unrestricted') {
    return Object.freeze({ mode: 'unrestricted' });
  }
  if (!Array.isArray(policy.recipients)) {
    throw new SmppRecipientAllowlistError('SMPP allow-list recipients must be an array');
  }
  const allowed = new Set<string>();
  policy.recipients.forEach((entry, index) => {
    const canonical = normalizeE164Recipient(entry);
    if (!canonical) {
      throw new SmppRecipientAllowlistError(
        `SMPP allow-list entry #${index + 1} is not a valid E.164 number`,
      );
    }
    allowed.add(canonical);
  });
  return Object.freeze({ mode: 'allowlist', allowed });
}

/** Evaluates a candidate recipient against the compiled fail-closed policy. */
export function evaluateSmppRecipientPolicy(
  compiled: CompiledSmppRecipientPolicy,
  recipient: unknown,
): SmppRecipientDecision {
  if (compiled.mode === 'closed') {
    return { allowed: false, reason: 'allowlist_unconfigured' };
  }
  const canonical = normalizeE164Recipient(recipient);
  if (!canonical) {
    return { allowed: false, reason: 'recipient_invalid' };
  }
  if (compiled.mode === 'unrestricted') {
    return { allowed: true, canonical };
  }
  if (compiled.allowed.size === 0) {
    return { allowed: false, reason: 'allowlist_empty' };
  }
  if (!compiled.allowed.has(canonical)) {
    return { allowed: false, reason: 'recipient_not_allowed' };
  }
  return { allowed: true, canonical };
}
