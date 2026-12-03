/**
 * Phase 5.0 PR-C — the provider webhook ingress path and its redaction (design spec Rev 2
 * §E.1, §E.8; OD-19).
 *
 * The path segment after `/webhooks/providers/` IS the provider's ingress key: an opaque
 * bearer secret. It must never reach a log line, a span attribute, a metric label or an
 * error body. Every place the application might record the request URL routes it through
 * `redactIngressPath` first:
 *   - the pino-http request serializer (`observability/logging.module.ts`);
 *   - the OpenTelemetry HTTP instrumentation request hook (`observability/tracing.ts`);
 *   - the ingress body-parser error handler (`webhook-body-parsing.ts`);
 *   - the global exception filter (`common/filters/all-exceptions.filter.ts`).
 * The reverse proxy's access log is redacted by the operator configuration in
 * `deploy/nginx/acc-webhook-ingress-redaction.conf` (OD-19).
 *
 * Webhook log-redaction remediation (G-1..G-7, 29-Nov-2026): every redaction point records a
 * FIXED template, never a path derived from the request, and a URL is recognised as ingress
 * after percent-decoding, slash-collapsing and lower-casing (G-5). Any `/webhooks` path other than
 * the two exact routes (in any letter case) is recorded as `INGRESS_REDACTED_PATH` and answered
 * by the ingress middleware with the uniform 404, so Nest's default 404 never echoes it.
 */

/** The controller path under the global prefix. */
export const INGRESS_CONTROLLER_PATH = 'webhooks/providers';

/** The route template recorded wherever the request is identified. */
export const INGRESS_ROUTE_TEMPLATE = '/api/v1/webhooks/providers/:providerKey';

/**
 * Phase 5.0 PR-E (owner-approved contract correction): the header form of the same ingress.
 * The key travels in `INGRESS_KEY_HEADER` and the path carries no secret. Exactly one form per
 * request: a key in the path AND the header, or in neither, is the uniform 401.
 */
export const INGRESS_HEADER_ROUTE_TEMPLATE = '/api/v1/webhooks/providers';

/** The dedicated header that carries the ingress key in the header form (lower case, as Node exposes it). */
export const INGRESS_KEY_HEADER = 'x-acc-webhook-ingress-key';

/** What replaces the key in a redacted path. */
export const INGRESS_KEY_PLACEHOLDER = ':providerKey';

/**
 * What any other `/webhooks` path — extra segments, or an encoded or doubled-slash variant — is
 * recorded as. The nginx reference map logs the same value.
 */
export const INGRESS_REDACTED_PATH = '[redacted-ingress]';

/** The uniform, path-free 404 message on every ingress-like URL (middleware and exception filter). */
export const INGRESS_UNIFORM_NOT_FOUND_MESSAGE = 'Not found';

/** The fixed message replacing any framework exception's message on an ingress-like URL. */
export const INGRESS_REFUSED_MESSAGE = 'The webhook request was refused';

/** Any path (any prefix, optional query) that addresses the ingress, capturing up to the key. */
const INGRESS_PATH = /(\/webhooks\/providers\/)[^/?#]*/i;

/** Exactly the ingress route: one key segment, an optional trailing slash, an optional query. */
const INGRESS_ROUTE = /\/webhooks\/providers\/[^/?#]+\/?(?:[?#].*)?$/i;

/** Exactly the header-form route: no key segment, an optional trailing slash, an optional query. */
const INGRESS_HEADER_ROUTE = /\/webhooks\/providers\/?(?:[?#].*)?$/i;

/** Whether `url` is exactly the header-form ingress route (`…/webhooks/providers`). */
export function isIngressHeaderRoute(url: string | undefined | null): boolean {
  return typeof url === 'string' && INGRESS_HEADER_ROUTE.test(url);
}

/**
 * The ingress key a request carries, in exactly one form. `pathKey` is the path segment of the
 * URL form (null on the header form). Returns '' — which resolves to no provider, the uniform
 * 401 — when the request carries the key in both forms, in neither, or more than once.
 */
export function ingressKeyFrom(
  pathKey: string | null,
  headers: Readonly<Record<string, string | readonly string[] | undefined>>,
): string {
  const raw = headers[INGRESS_KEY_HEADER];
  if (Array.isArray(raw)) return '';
  const header = raw as string | undefined;
  if (pathKey !== null) return header === undefined ? pathKey : '';
  return header ?? '';
}

/** The request headers without the ingress-key header: nothing downstream ever sees the key. */
export function withoutIngressKeyHeader<T extends Readonly<Record<string, unknown>>>(
  headers: T,
): T {
  if (!(INGRESS_KEY_HEADER in headers)) return headers;
  const { [INGRESS_KEY_HEADER]: _key, ...rest } = headers;
  return rest as T;
}

/**
 * Whether `url` is exactly the ingress route (`…/webhooks/providers/<one segment>`). Any other
 * URL that `isIngressPath` matches — extra segments — has no handler, and Nest's default 404
 * would echo the path (and the key) in its message: the ingress middleware answers those itself.
 */
export function isIngressRoute(url: string | undefined | null): boolean {
  return typeof url === 'string' && INGRESS_ROUTE.test(url);
}

/** Whether `url` addresses the provider webhook ingress. */
export function isIngressPath(url: string | undefined | null): boolean {
  return typeof url === 'string' && INGRESS_PATH.test(url);
}

/** A `webhooks` (or `webhook`) path segment, in a normalised path. */
const WEBHOOK_SEGMENT = /(?:^|\/)webhooks?(?:\/|$)/;

/**
 * Decoding rounds before a path is treated as undecodable (Gemini review F-01). Each round
 * peels one layer of percent-encoding; 16 is far beyond what a router or proxy applies.
 */
export const MAX_DECODE_ROUNDS = 16;
/** What an undecodable path normalises to: ingress-like, so it is always redacted. */
const UNDECODABLE_PATH = '/webhooks/__undecodable__';

/**
 * Percent-decodes every well-formed `%XX` escape, repeatedly (double encoding), leaving a
 * malformed escape as it is. Never throws (unlike `decodeURIComponent`), so no input can make
 * a URL skip recognition.
 */
function decodeLoosely(path: string): string {
  let current = path;
  for (let round = 0; round < MAX_DECODE_ROUNDS; round += 1) {
    const next = current.replace(/%([0-9a-f]{2})/gi, (_escape, hex: string) =>
      String.fromCharCode(parseInt(hex, 16)),
    );
    if (next === current) return current;
    current = next;
  }
  // Gemini review F-01: still changing after the bound — an encoding nested deeper than any
  // router or proxy decodes. Fail closed: recognise it as ingress-like, so it is redacted.
  return UNDECODABLE_PATH;
}

/**
 * The path of `url` as a router or proxy might see it: query and fragment dropped, escapes
 * decoded, backslashes and repeated slashes collapsed to one slash, lower-cased. Used only to
 * RECOGNISE an ingress-like URL (G-5); nothing records it.
 */
export function normalizedRequestPath(url: string): string {
  const path = url.split(/[?#]/, 1)[0]!;
  return decodeLoosely(path)
    .replace(/[\\/]+/g, '/')
    .toLowerCase();
}

/**
 * Whether `url`, once normalised, has a `webhooks` path segment: the ingress in any spelling
 * (an encoded, doubled-slash or upper-case variant, an extra segment, a singular `webhook`).
 */
export function isWebhookLikeUrl(url: string | undefined | null): boolean {
  return typeof url === 'string' && WEBHOOK_SEGMENT.test(normalizedRequestPath(url));
}

/**
 * Whether `url` addresses the ingress in either form — the URL form (`…/webhooks/providers/<key>`,
 * any extra segments) or the header form (`…/webhooks/providers`, PR-E) — or is any variant
 * spelling of a `/webhooks` path (G-5). Every redaction point uses this, so no form's query string
 * or key reaches a log line, a span or an error body.
 */
export function isIngressUrl(url: string | undefined | null): boolean {
  return isIngressHeaderRoute(url) || isIngressPath(url) || isWebhookLikeUrl(url);
}

/**
 * The fixed template recorded for `url` — the header-form template, the URL-form template (exactly
 * one key segment) or `INGRESS_REDACTED_PATH` for any other ingress-like URL — or null when `url`
 * is not ingress. Nothing from the request line is ever part of the result.
 */
export function ingressTemplate(url: string | undefined | null): string | null {
  if (typeof url !== 'string' || !isIngressUrl(url)) return null;
  if (isIngressHeaderRoute(url)) return INGRESS_HEADER_ROUTE_TEMPLATE;
  if (isIngressRoute(url)) return INGRESS_ROUTE_TEMPLATE;
  return INGRESS_REDACTED_PATH;
}

/**
 * On any ingress-like URL, its fixed template (`ingressTemplate`): the query, fragment, key and
 * every other part of the path are dropped. Any other URL unchanged. Total and side-effect free:
 * safe in every serializer.
 */
export function redactIngressPath<T extends string | undefined | null>(url: T): T {
  return (ingressTemplate(url) ?? url) as T;
}

/** The span attributes the HTTP instrumentation may fill with the request target. */
const URL_ATTRIBUTES = [
  'http.target',
  'http.url',
  'url.path',
  'url.full',
  'url.query',
  'http.route',
] as const;

/** The subset of an OpenTelemetry span the request hook needs. */
export interface RedactableSpan {
  setAttribute(key: string, value: string): unknown;
  updateName(name: string): unknown;
}

/**
 * The OpenTelemetry HTTP `requestHook` for incoming requests: on any ingress-like URL, overwrite
 * every URL-bearing attribute with the fixed template (`ingressTemplate`), set `http.route` to it
 * and name the span after it (spec §E.8). Any other request is left alone.
 */
export function redactIngressSpan(
  span: RedactableSpan,
  request: { url?: string; method?: string },
): void {
  const template = ingressTemplate(request.url);
  if (template === null) return;
  const redacted = template;
  for (const attribute of URL_ATTRIBUTES) {
    span.setAttribute(
      attribute,
      attribute === 'http.route'
        ? template
        : attribute === 'url.query'
          ? ''
          : attribute === 'http.url' || attribute === 'url.full'
            ? `[redacted]${redacted}`
            : redacted,
    );
  }
  span.updateName(`${request.method ?? 'POST'} ${template}`);
}
