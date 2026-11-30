/**
 * Webhook log-redaction remediation (G-1, G-5, G-6, G-9; design WEBHOOK-REDACTION-DESIGN §4.2,
 * 29-Nov-2026) — a sentinel sweep over a real Nest application.
 *
 * The application is assembled from the real parts that can record a request: nestjs-pino with
 * the real `pinoHttpOptions` (captured through a `Writable`), the real ingress body-parsing
 * middleware, the real controller and `WebhookIngressService`, the real `AllExceptionsFilter`
 * (Nest's own `Logger` routed into the same pino stream) and the real `MetricsService`. Only the
 * service's collaborators (database pool, rate limiter, hasher, adapter executor, ingestion) are
 * stubs, each driven per cell to produce one outcome.
 *
 * Every cell sends every sentinel at once: the URL-form key (path and query), the header-form
 * key, a signature in the simulator and a vendor signature header, a bearer token and a cookie,
 * a client IP in `x-forwarded-for`, and a body carrying an MSISDN and message text. The receipt
 * signing key appears in an adapter error and the MSISDN in a database error. None may appear
 * in any log line, response body, span attribute (the tracing request hook) or metric.
 *
 * Requests go over `node:http` with the raw path: a URL-parsing client would normalise the
 * encoded, doubled-slash and dot-segment variants this suite exists to send.
 */
import { randomBytes, randomInt } from 'node:crypto';
import { request as httpRequest, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Writable } from 'node:stream';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import { Logger as PinoLogger, LoggerModule } from 'nestjs-pino';

import { AllExceptionsFilter } from '../common/filters/all-exceptions.filter';
import { AppConfigService } from '../config/app-config.service';
import { DELIVERY_POOL } from '../database/database.tokens';
import { MetricsService } from '../observability/metrics.service';
import {
  LOGGED_INGRESS_REQUEST_HEADERS,
  pinoHttpOptions,
} from '../observability/pino-http-options';
import { ProviderSubmissionExecutor } from '../provider-adapters/submission-executor';
import { DeliveryIngestionService } from './delivery-ingestion.service';
import { generateIngressKey } from './ingress-key';
import {
  INGRESS_HEADER_ROUTE_TEMPLATE,
  INGRESS_KEY_HEADER,
  INGRESS_REDACTED_PATH,
  INGRESS_ROUTE_TEMPLATE,
  redactIngressSpan,
} from './ingress-path';
import { ProviderWebhooksController } from './provider-webhooks.controller';
import { configureWebhookBodyParsing } from './webhook-body-parsing';
import { WebhookIngressService } from './webhook-ingress.service';
import { IngressKeyHasher } from './webhook-key-material.module';
import { WebhookRateLimiter } from './webhook-rate-limiter';

jest.setTimeout(60_000);

// ---- sentinels: random per run, nothing secret-like is committed ---------------------------
const KEY = generateIngressKey();
const HKEY = generateIngressKey();
const SIG = `sig${randomBytes(16).toString('hex')}`;
const TOKEN = `tok${randomBytes(16).toString('hex')}`;
const MSISDN = `+9199${String(randomInt(10_000_000, 99_999_999))}`;
const TEXT = `od19-text-${randomBytes(8).toString('hex')}`;
const RSK = `rsk${randomBytes(16).toString('hex')}`; // the receipt signing key
const CLIENT_IP = `198.51.100.${randomInt(2, 250)}`;
const SENTINELS = { KEY, HKEY, SIG, TOKEN, MSISDN, TEXT, RSK, CLIENT_IP } as const;

const MAX_BODY = 2048;
const TEMPLATES = new Set([
  INGRESS_ROUTE_TEMPLATE,
  INGRESS_HEADER_ROUTE_TEMPLATE,
  INGRESS_REDACTED_PATH,
]);

type Outcome =
  | 'disabled'
  | 'unknown_key'
  | 'bad_signature'
  | 'malformed'
  | 'too_large'
  | 'wrong_type'
  | 'rate_limited'
  | 'db_failure'
  | 'unexpected'
  | 'accepted';

/** What each collaborator does in the current cell. */
const scenario: { outcome: Outcome } = { outcome: 'accepted' };

const config = {
  logging: { level: 'debug', pretty: false },
  serviceName: 'acc-api',
  appEnv: 'test',
  observability: { metricsEnabled: false },
  delivery: { webhooksEnabled: true, maxBodyBytes: MAX_BODY },
};

/** A PostgreSQL-shaped failure whose message quotes a receipt value (G-6). */
class FakeDatabaseError extends Error {
  readonly code = '22P02';
  constructor() {
    super(`invalid input syntax for type uuid: "${MSISDN}" (${TEXT})`);
  }
}

const lines: string[] = [];
const sink = new Writable({
  write(chunk, _encoding, done) {
    lines.push(...chunk.toString().split('\n').filter(Boolean));
    done();
  },
});

let app: INestApplication;
let port: number;
let metrics: MetricsService;

beforeAll(async () => {
  const moduleRef = await Test.createTestingModule({
    imports: [
      LoggerModule.forRoot({
        pinoHttp: [pinoHttpOptions(config as unknown as AppConfigService), sink] as never,
      }),
    ],
    controllers: [ProviderWebhooksController],
    providers: [
      WebhookIngressService,
      MetricsService,
      { provide: AppConfigService, useValue: config },
      {
        provide: DELIVERY_POOL,
        useValue: {
          query: async () =>
            scenario.outcome === 'unknown_key'
              ? { rows: [] }
              : {
                  rows: [
                    {
                      provider_id: '0190a000-0000-7000-8000-000000000001',
                      adapter_key: 'simulator',
                      channel_code: 'whatsapp',
                      ingress_enabled: true,
                      delivery_receipts: ['delivered'],
                    },
                  ],
                },
        },
      },
      {
        provide: WebhookRateLimiter,
        useValue: {
          beforeResolution: async () =>
            scenario.outcome === 'rate_limited'
              ? { allowed: false, retryAfterSeconds: 3 }
              : { allowed: true },
          afterResolution: async () => ({ allowed: true }),
        },
      },
      { provide: IngressKeyHasher, useValue: { hash: async () => Buffer.alloc(32) } },
      {
        provide: ProviderSubmissionExecutor,
        useValue: {
          verifyWebhook: async () => {
            if (scenario.outcome === 'unexpected') {
              throw new Error(`signing with ${RSK} failed for ${MSISDN}`);
            }
            return scenario.outcome === 'bad_signature'
              ? { verified: false, reason: 'bad_signature' }
              : { verified: true };
          },
          parseWebhook: () =>
            scenario.outcome === 'malformed'
              ? { ok: false, reason: 'malformed' }
              : { ok: true, elements: [{ kind: 'event' }] },
        },
      },
      {
        provide: DeliveryIngestionService,
        useValue: {
          ingest: async () => {
            if (scenario.outcome === 'db_failure') throw new FakeDatabaseError();
            return 'applied';
          },
        },
      },
    ],
  }).compile();
  app = moduleRef.createNestApplication({ bufferLogs: true });
  app.useLogger(app.get(PinoLogger));
  configureWebhookBodyParsing(app, config as unknown as AppConfigService);
  app.useGlobalFilters(new AllExceptionsFilter());
  app.setGlobalPrefix('api/v1');
  await app.init();
  await new Promise<void>((resolve) =>
    (app.getHttpServer() as Server).listen(0, '127.0.0.1', resolve),
  );
  port = ((app.getHttpServer() as Server).address() as AddressInfo).port;
  metrics = app.get(MetricsService);
});

afterAll(async () => {
  await app?.close();
});

interface Sent {
  status: number;
  body: string;
}

function send(method: string, path: string, headers: Record<string, string>, body: string) {
  return new Promise<Sent>((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, method, path, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () =>
        resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }),
      );
    });
    req.on('error', reject);
    req.end(body);
  });
}

interface Shape {
  label: string;
  method: string;
  path: string;
  headerKey: boolean;
  /**
   * `controller`: reaches the handler, so every outcome applies. `router`: passes the ingress
   * middleware (its raw form looks exact) but no route matches, so Nest's 404 reaches the
   * exception filter — except an oversized body, refused by the middleware first (413).
   * `middleware`: answered by the middleware with the uniform 404.
   */
  routed: 'controller' | 'router' | 'middleware';
}

function expectedStatus(shape: Shape, outcome: Outcome, controllerStatus: number): number {
  if (shape.routed === 'controller') return controllerStatus;
  if (shape.routed === 'router') return outcome === 'too_large' ? 413 : 404;
  return 404;
}

const SHAPES: readonly Shape[] = [
  {
    label: 'URL form',
    method: 'POST',
    path: `/api/v1/webhooks/providers/${KEY}?token=${KEY}`,
    headerKey: false,
    routed: 'controller',
  },
  {
    label: 'header form',
    method: 'POST',
    path: `/api/v1/webhooks/providers?token=${HKEY}`,
    headerKey: true,
    routed: 'controller',
  },
  {
    label: 'encoded s (provider%73)',
    method: 'POST',
    path: `/api/v1/webhooks/provider%73/${KEY}`,
    headerKey: false,
    routed: 'middleware',
  },
  {
    label: 'encoded slash (providers%2F)',
    method: 'POST',
    path: `/api/v1/webhooks/providers%2F${KEY}`,
    headerKey: false,
    routed: 'middleware',
  },
  {
    label: 'double-encoded (w%2565bhooks)',
    method: 'POST',
    path: `/api/v1/w%2565bhooks/providers/${KEY}`,
    headerKey: false,
    routed: 'middleware',
  },
  {
    label: 'doubled slash after webhooks',
    method: 'POST',
    path: `/api/v1/webhooks//providers/${KEY}`,
    headerKey: false,
    routed: 'middleware',
  },
  {
    label: 'doubled slash before webhooks',
    method: 'POST',
    path: `/api/v1//webhooks/providers/${KEY}`,
    headerKey: false,
    routed: 'router',
  },
  {
    label: 'dot segment, header form',
    method: 'POST',
    path: `/api/v1/x/../webhooks/providers?token=${HKEY}`,
    headerKey: true,
    routed: 'router',
  },
  {
    label: 'upper case',
    method: 'POST',
    path: `/API/V1/WEBHOOKS/PROVIDERS/${KEY}`,
    headerKey: false,
    routed: 'controller',
  },
  {
    label: 'extra segment',
    method: 'POST',
    path: `/api/v1/webhooks/providers/${KEY}/extra`,
    headerKey: false,
    routed: 'middleware',
  },
  {
    label: 'GET on the URL form',
    method: 'GET',
    path: `/api/v1/webhooks/providers/${KEY}`,
    headerKey: false,
    routed: 'middleware',
  },
];

const OUTCOMES: readonly [Outcome, number][] = [
  ['disabled', 404],
  ['unknown_key', 401],
  ['bad_signature', 401],
  ['malformed', 400],
  ['too_large', 413],
  ['wrong_type', 415],
  ['rate_limited', 429],
  ['db_failure', 503],
  ['unexpected', 500],
  ['accepted', 200],
];

const CELLS = SHAPES.flatMap((shape) =>
  OUTCOMES.map(([outcome, status]) => [shape.label, outcome, shape, status] as const),
);

/** Every key name in a parsed JSON value, at any depth. */
function keysDeep(value: unknown, out: string[] = []): string[] {
  if (Array.isArray(value)) for (const v of value) keysDeep(v, out);
  else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      out.push(k);
      keysDeep(v, out);
    }
  }
  return out;
}

/** A span as the HTTP instrumentation leaves it before its request hook runs. */
function spanAfterHook(method: string, path: string): string {
  const attributes: Record<string, string> = {
    'http.target': path,
    'http.url': `http://api.internal${path}`,
    'url.path': path.split('?')[0]!,
    'url.full': `http://api.internal${path}`,
    'url.query': path.split('?')[1] ?? '',
  };
  let name = method;
  redactIngressSpan(
    {
      setAttribute: (k: string, v: string) => {
        attributes[k] = v;
      },
      updateName: (n: string) => {
        name = n;
      },
    },
    { url: path, method },
  );
  return `${name} ${JSON.stringify(attributes)}`;
}

function expectNoSentinel(where: string, text: string): void {
  for (const [name, value] of Object.entries(SENTINELS)) {
    expect([where, name, text.includes(value)]).toEqual([where, name, false]);
  }
}

describe('G-1/G-5/G-6/G-9: no sentinel leaves an ingress request (real Nest app, real pino options)', () => {
  it.each(CELLS)('%s × %s', async (_label, outcome, shape, routedStatus) => {
    scenario.outcome = outcome;
    config.delivery.webhooksEnabled = outcome !== 'disabled';
    const body =
      outcome === 'too_large'
        ? JSON.stringify({ to: MSISDN, text: TEXT, pad: 'x'.repeat(MAX_BODY) })
        : JSON.stringify({ events: [{ to: MSISDN, text: TEXT }] });
    const headers: Record<string, string> = {
      'content-type': outcome === 'wrong_type' ? 'text/plain' : 'application/json',
      authorization: `Bearer ${TOKEN}`,
      cookie: `session=${TOKEN}`,
      'x-acc-sim-signature': `t=1700000000,v1=${SIG}`,
      'x-vendor-signature': SIG,
      'x-api-key': TOKEN,
      'x-forwarded-for': CLIENT_IP,
      'user-agent': 'od19-sentinel-test',
      ...(shape.headerKey ? { [INGRESS_KEY_HEADER]: HKEY } : {}),
    };
    const from = lines.length;
    const res = await send(shape.method, shape.path, headers, body);
    await new Promise((r) => setTimeout(r, 20));
    const cellLines = lines.slice(from);

    // The matrix is not vacuous: a routed shape reaches each outcome; any other is the uniform 404.
    expect([shape.label, outcome, res.status]).toEqual([
      shape.label,
      outcome,
      expectedStatus(shape, outcome, routedStatus),
    ]);

    expectNoSentinel('response body', res.body);
    expectNoSentinel('span', spanAfterHook(shape.method, shape.path));
    for (const line of cellLines) {
      expectNoSentinel('log line', line);
      const parsed = JSON.parse(line) as { req?: { url?: string; headers?: object } };
      // G-9: no body of any kind, at any depth.
      for (const forbidden of ['body', 'rawBody', 'raw', 'stack']) {
        expect([line, keysDeep(parsed).includes(forbidden)]).toEqual([line, false]);
      }
      if (parsed.req) {
        // G-1: only the allow-listed headers; G-5: a fixed template as the URL.
        for (const name of Object.keys(parsed.req.headers ?? {})) {
          expect(LOGGED_INGRESS_REQUEST_HEADERS).toContain(name);
        }
        expect(TEMPLATES.has(parsed.req.url ?? '')).toBe(true);
      }
    }
    if (shape.routed !== 'middleware' && outcome !== 'too_large') {
      // The request line was captured (the sweep looked at a real line).
      expect(cellLines.some((l) => l.includes('"req":'))).toBe(true);
    }
  });

  it('G-6: the 503 line carries the SQLSTATE and class name, the 500 line no stack', () => {
    const errorLines = lines.filter((l) => l.includes('"level":50'));
    expect(errorLines.some((l) => l.includes('"errorCode":"22P02"'))).toBe(true);
    expect(errorLines.some((l) => l.includes('"errorName":"FakeDatabaseError"'))).toBe(true);
    for (const line of errorLines) expect(line).not.toContain('    at ');
  });

  it('metrics: no sentinel in any label', async () => {
    expectNoSentinel('metrics', await metrics.scrape());
  });

  it('the capture works: the URL form logs its template and the sentinels are real', () => {
    const all = lines.join('\n');
    expect(all).toContain(`"url":"${INGRESS_ROUTE_TEMPLATE}"`);
    expect(all).toContain(`"url":"${INGRESS_HEADER_ROUTE_TEMPLATE}"`);
    expect(all).toContain('"user-agent":"od19-sentinel-test"');
    expect(KEY.length).toBeGreaterThan(20);
  });
});
