/**
 * Webhook log-redaction remediation G-6 (29-Nov-2026): what an error log line may say about a
 * failure on a path that handles untrusted input (the provider webhook ingress).
 *
 * An error's `message`, `detail` and `stack` can embed input values — PostgreSQL's
 * `invalid input syntax for type uuid: "…"` quotes the offending value, which on the ingress
 * comes from a receipt field. Only the error's class name and a code drawn from a fixed
 * alphabet (a PostgreSQL SQLSTATE such as `22P02`, or a Node code such as `ECONNREFUSED`) are
 * kept; anything else is dropped. The correlation id on the same line links it to metrics and
 * traces.
 */

/** A class name: a short identifier, never free text. */
const CLASS_NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
/** A PostgreSQL SQLSTATE (`22P02`) or an upper-case library code (`ECONNREFUSED`, `ERR_X`). */
const CODE = /^(?:[0-9A-Z]{5}|[A-Z][A-Z0-9_]{1,39})$/;

export interface SafeErrorFacts {
  readonly errorName: string;
  readonly errorCode?: string;
}

export function safeErrorFacts(error: unknown): SafeErrorFacts {
  const name =
    error instanceof Error && CLASS_NAME.test(error.constructor?.name ?? '')
      ? error.constructor.name
      : error instanceof Error
        ? 'Error'
        : typeof error;
  const rawCode =
    error !== null && typeof error === 'object' ? (error as { code?: unknown }).code : undefined;
  const code = typeof rawCode === 'string' && CODE.test(rawCode) ? rawCode : undefined;
  return code === undefined ? { errorName: name } : { errorName: name, errorCode: code };
}
