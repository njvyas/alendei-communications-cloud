/**
 * The pino-http options of the API (`OBSERVABILITY.md` §2), in a file of their own so they
 * can be built — and tested — without importing the Nest configuration module (whose
 * `ConfigModule.forRoot` validates the environment at import time). `LoggingModule` uses
 * exactly these options.
 */
import { trace } from '@opentelemetry/api';

import { RequestContext } from '../common/context/request-context';
import type { AppConfigService } from '../config/app-config.service';
import { isIngressUrl, redactIngressPath } from '../webhooks/ingress-path';

/**
 * Structured JSON logging (`OBSERVABILITY.md` §2).
 *
 * Every line carries the fixed base schema plus the correlation keys, so a
 * request can be reconstructed end to end from logs alone. Credential material
 * and PII-bearing headers are redacted by default: a log statement has to opt in
 * explicitly (and be reviewed) to carry anything sensitive.
 */
export const REDACTED_PATHS = [
  'req.headers.authorization',
  'req.headers.cookie',
  'req.headers["x-api-key"]',
  'req.headers["proxy-authorization"]',
  // Phase 5.0 PR-E: the provider webhook ingress key in its header form (and the operator
  // simulator trigger, which receives it the same way).
  'req.headers["x-acc-webhook-ingress-key"]',
  // …and wherever a headers object is logged ad hoc (one or two levels deep).
  'headers["x-acc-webhook-ingress-key"]',
  '*.headers["x-acc-webhook-ingress-key"]',
  'res.headers["set-cookie"]',
  'password',
  'passwordHash',
  'password_hash',
  'refreshToken',
  'refresh_token',
  'refreshTokenHash',
  'accessToken',
  'access_token',
  'apiKey',
  'api_key',
  'keyHash',
  'key_hash',
  'secret',
  'ticket',
  'ticketHash',
  'credential',
  '*.password',
  '*.secret',
  '*.apiKey',
  '*.accessToken',
  '*.refreshToken',
];

/**
 * Webhook log-redaction remediation G-1 (29-Nov-2026): request and response headers are logged
 * through an ALLOW-list, never wholesale. pino's standard request serializer copies every
 * header, and the redact list above is a deny-list: a vendor signature header (any name), the
 * simulator's `x-acc-sim-signature`, a vendor bearer header or `x-forwarded-for` (a client IP)
 * would be logged. Only the names below survive; everything else is dropped, whatever its name.
 * The redact list stays as a second layer for objects logged ad hoc.
 *
 * Never add a credential- or identity-bearing name here (`authorization`, `cookie`, any
 * `*-key`, `*signature*`, `*token*`, `x-forwarded-*`): `log-redaction.architecture.spec.ts`
 * pins these lists.
 */
export const LOGGED_REQUEST_HEADERS: readonly string[] = Object.freeze([
  'accept',
  'content-length',
  'content-type',
  'host',
  'user-agent',
  'x-correlation-id',
  'x-request-id',
]);

/** On the provider webhook ingress (either form, any variant): the design's three names only. */
export const LOGGED_INGRESS_REQUEST_HEADERS: readonly string[] = Object.freeze([
  'content-length',
  'content-type',
  'user-agent',
]);

export const LOGGED_RESPONSE_HEADERS: readonly string[] = Object.freeze([
  'content-length',
  'content-type',
  'retry-after',
  'x-correlation-id',
  'x-request-id',
]);

type HeaderBag = Record<string, unknown> | undefined;

/** A copy of `headers` holding only the allow-listed names (header names are lower case). */
export function allowListedHeaders(
  headers: HeaderBag,
  allowed: readonly string[],
): Record<string, unknown> {
  const kept: Record<string, unknown> = {};
  if (!headers || typeof headers !== 'object') return kept;
  for (const name of allowed) {
    if (Object.prototype.hasOwnProperty.call(headers, name) && headers[name] !== undefined) {
      kept[name] = headers[name];
    }
  }
  return kept;
}

/** The serialized request as pino's standard serializer hands it over. */
interface SerializedRequest {
  id?: unknown;
  method?: string;
  url?: string;
  query?: unknown;
  params?: unknown;
  headers?: HeaderBag;
  remoteAddress?: string;
  remotePort?: number;
}

/**
 * The logged request: an allow-list of FIELDS as well as of headers, so nothing attached to the
 * request later (a body, a raw buffer) can reach a line. On the ingress the URL is the fixed
 * template and `params` and `query` are dropped.
 */
export function serializeRequest(req: SerializedRequest): Record<string, unknown> {
  // Gemini review F-02: decide on every URL the request is known by — the serialized `url`
  // (pino-std-serializers already prefers `originalUrl`) and the raw request's `originalUrl` and
  // `url` — so a router that rewrites `req.url` can never turn an ingress request into a logged
  // raw path, whatever the serializer library does.
  const raw = (req as { raw?: { originalUrl?: unknown; url?: unknown } }).raw;
  const candidates = [req.url, raw?.originalUrl, raw?.url].filter(
    (u): u is string => typeof u === 'string',
  );
  const ingressUrl = candidates.find((u) => isIngressUrl(u));
  const ingress = ingressUrl !== undefined;
  return {
    id: req.id,
    method: req.method,
    url: ingress ? redactIngressPath(ingressUrl) : req.url,
    ...(ingress ? {} : { query: req.query, params: req.params }),
    headers: allowListedHeaders(
      req.headers,
      ingress ? LOGGED_INGRESS_REQUEST_HEADERS : LOGGED_REQUEST_HEADERS,
    ),
    remoteAddress: req.remoteAddress,
    remotePort: req.remotePort,
  };
}

/** The logged response: the status and the allow-listed headers only. */
export function serializeResponse(res: {
  statusCode?: number;
  headers?: HeaderBag;
}): Record<string, unknown> {
  return {
    statusCode: res.statusCode,
    headers: allowListedHeaders(res.headers, LOGGED_RESPONSE_HEADERS),
  };
}

/**
 * The pino-http options (exported so a test can drive the real configuration).
 *
 * Phase 5.0 PR-C (OD-19, spec §E.8): the request serializer redacts the provider webhook
 * ingress key — the path segment after `/webhooks/providers/` — from `req.url` and drops
 * `req.params` and `req.query` on that path (a misbehaving client may repeat the key in the
 * query string), so no request log line ever carries the key. PR-E: the same for the header
 * form (`/webhooks/providers`): its query string is dropped too (`isIngressUrl`). G-1/G-5
 * (29-Nov-2026): headers are allow-listed on every route, and every ingress-like URL is logged
 * as a fixed template (`serializeRequest`).
 */
export function pinoHttpOptions(config: AppConfigService) {
  return {
    level: config.logging.level,
    base: {
      service: config.serviceName,
      environment: config.appEnv,
    },
    redact: { paths: REDACTED_PATHS, censor: '[redacted]' },
    serializers: {
      req: serializeRequest,
      res: serializeResponse,
    },
    // Correlation keys are attached to every line, including lines emitted
    // deep inside a call stack with no access to the request object.
    mixin() {
      const store = RequestContext.get();
      const span = trace.getActiveSpan();
      const traceId = span?.spanContext().traceId ?? store?.traceId ?? null;
      if (!store) return traceId ? { traceId } : {};
      return {
        correlationId: store.correlationId,
        requestId: store.requestId,
        ...(store.causationId ? { causationId: store.causationId } : {}),
        ...(traceId ? { traceId } : {}),
        ...(store.principal?.tenant.orgId ? { orgId: store.principal.tenant.orgId } : {}),
        ...(store.principal?.userId ? { userId: store.principal.userId } : {}),
        ...(store.principal?.actorType ? { actorType: store.principal.actorType } : {}),
      };
    },
    autoLogging: {
      ignore: (req: { url?: string }) => {
        const url = req.url ?? '';
        return url.startsWith('/metrics') || url.startsWith('/health/live');
      },
    },
    customProps: () => ({}),
    // G-6: on the ingress the completion line of a failed request carries no error object at
    // all — no message, no stack (an attached error could quote request input); its status is
    // already in `res.statusCode`.
    customErrorObject: (
      req: { originalUrl?: string; url?: string },
      _res: unknown,
      _error: unknown,
      value: Record<string, unknown>,
    ) => {
      if (!isIngressUrl(req.originalUrl ?? req.url)) return value;
      const { err: _err, ...rest } = value;
      return rest;
    },
    ...(config.logging.pretty
      ? {
          transport: {
            target: 'pino-pretty',
            options: { singleLine: true, translateTime: 'SYS:HH:MM:ss.l' },
          },
        }
      : {}),
  };
}
