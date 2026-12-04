/**
 * R-9 Security Control — fail-closed SMPP recipient allow-list and shared E.164 canonicalizer.
 *
 * Used across configuration validation, `ProviderSubmissionExecutor`, `SmppAdapter`, and
 * `planSmppSubmission` so recipient syntax, leading/trailing whitespace rejection, and canonical
 * E.164 form (`+<digits>`) are enforced identically across all layers.
 *
 * Security invariants:
 *   - Omitting `recipientPolicy` (`undefined`) or configuring an empty allow-list fails closed
 *     (refuses 100% of recipients before any socket or PDU write).
 *   - Runtime `submission.recipient` rejects leading, trailing, and internal whitespace strictly.
 *   - Refusal and configuration errors never echo any phone number.
 */

export const MAX_PERMITTED_REAL_RECIPIENTS = 10;

const E164_CANONICAL = /^\+([1-9][0-9]{5,14})$/;
const E164_FLEXIBLE = /^\+?([1-9][0-9]{5,14})$/;

export type SmppRecipientPolicy =
  | {
      readonly mode: 'allowlist';
      readonly recipients: readonly string[];
      readonly requireLeadingPlus?: boolean;
    }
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
 * Canonicalizes a strict E.164 recipient (`+` + 6..15 digits, no leading zero) without trimming.
 * Rejects leading/trailing whitespace, internal spaces, punctuation, `00` prefixes, and
 * non-ASCII characters so runtime executor, adapter, and submit planner agree identically.
 */
export function canonicalizeE164Recipient(
  raw: unknown,
  options: { readonly requireLeadingPlus?: boolean } = {},
): string | null {
  if (typeof raw !== 'string') return null;
  const pattern = options.requireLeadingPlus ? E164_CANONICAL : E164_FLEXIBLE;
  const match = pattern.exec(raw);
  return match ? `+${match[1]!}` : null;
}

/** Alias preserving existing public name; validates strict non-whitespace E.164 -> `+<digits>`. */
export function normalizeE164Recipient(raw: unknown): string | null {
  return canonicalizeE164Recipient(raw);
}

/**
 * Parses a comma-separated environment allow-list string strictly (trims CSV delimiter whitespace).
 * Throws `SmppRecipientAllowlistError` (without echoing phone numbers) if any entry is invalid or
 * exceeds `MAX_PERMITTED_REAL_RECIPIENTS`.
 */
export function parseSmppRecipientAllowlistCsv(
  raw: string,
  options: { readonly requireLeadingPlus?: boolean } = {},
): readonly string[] {
  if (typeof raw !== 'string') {
    throw new SmppRecipientAllowlistError('SMPP recipient allow-list must be a string');
  }
  const entries = raw
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  if (entries.length > MAX_PERMITTED_REAL_RECIPIENTS) {
    throw new SmppRecipientAllowlistError(
      `SMPP recipient allow-list must have at most ${MAX_PERMITTED_REAL_RECIPIENTS} entries`,
    );
  }
  const seen = new Set<string>();
  entries.forEach((entry, index) => {
    const canonical = canonicalizeE164Recipient(entry, options);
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
  if (policy.recipients.length > MAX_PERMITTED_REAL_RECIPIENTS) {
    throw new SmppRecipientAllowlistError(
      `SMPP allow-list must have at most ${MAX_PERMITTED_REAL_RECIPIENTS} recipients`,
    );
  }
  const allowed = new Set<string>();
  policy.recipients.forEach((entry, index) => {
    const canonical = canonicalizeE164Recipient(entry, {
      requireLeadingPlus: policy.requireLeadingPlus ?? false,
    });
    if (!canonical) {
      throw new SmppRecipientAllowlistError(
        `SMPP allow-list entry #${index + 1} is not a valid E.164 number`,
      );
    }
    allowed.add(canonical);
  });
  return Object.freeze({ mode: 'allowlist', allowed });
}

/** Evaluates a candidate runtime recipient against the compiled fail-closed policy. */
export function evaluateSmppRecipientPolicy(
  compiled: CompiledSmppRecipientPolicy,
  recipient: unknown,
): SmppRecipientDecision {
  if (compiled.mode === 'closed') {
    return { allowed: false, reason: 'allowlist_unconfigured' };
  }
  const canonical = canonicalizeE164Recipient(recipient);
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
