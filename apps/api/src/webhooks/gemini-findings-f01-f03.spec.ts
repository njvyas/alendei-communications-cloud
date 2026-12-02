import { Logger } from '@nestjs/common';
import type Redis from 'ioredis';

import type { AppConfigService } from '../config/app-config.service';
import { serializeRequest } from '../observability/pino-http-options';
import { generateIngressKey } from './ingress-key';
import {
  INGRESS_REDACTED_PATH,
  MAX_DECODE_ROUNDS,
  isIngressUrl,
  normalizedRequestPath,
  redactIngressPath,
} from './ingress-path';
import { WebhookRateLimiter } from './webhook-rate-limiter';

/**
 * Gemini review of 414d4d9 (attempt 3, ACCEPT WITH CONDITIONS), findings F-01 to F-03,
 * remediated on feat/webhook-redaction.
 */

// A real-format key generated per run: nothing key-like is committed (secret scan).
const KEY = generateIngressKey();

/** `segment` percent-encoded `layers` times (each layer encodes the previous one's `%`). */
function encodeLayers(segment: string, layers: number): string {
  let out = segment.replace(/./g, (c) => `%${c.charCodeAt(0).toString(16).padStart(2, '0')}`);
  for (let i = 1; i < layers; i += 1) out = out.replace(/%/g, '%25');
  return out;
}

describe('F-01: deeply nested percent-encoding never escapes ingress recognition', () => {
  it.each([1, 4, 5, 8, MAX_DECODE_ROUNDS - 1])(
    '"webhooks" encoded %i times is recognised and redacted',
    (layers) => {
      const url = `/api/v1/${encodeLayers('webhooks', layers)}/providers/${KEY}`;
      expect(isIngressUrl(url)).toBe(true);
      expect(redactIngressPath(url)).toBe(INGRESS_REDACTED_PATH);
      expect(redactIngressPath(url)).not.toContain(KEY);
    },
  );

  it.each([MAX_DECODE_ROUNDS + 1, 24])(
    'beyond the decoding bound (%i layers) it fails closed: still ingress-like, still redacted',
    (layers) => {
      const url = `/api/v1/${encodeLayers('anything', layers)}/${KEY}`;
      expect(normalizedRequestPath(url)).toContain('/webhooks/');
      expect(isIngressUrl(url)).toBe(true);
      expect(redactIngressPath(url)).not.toContain(KEY);
    },
  );

  it('an ordinary path with ordinary escapes is unaffected', () => {
    for (const url of ['/api/v1/contacts/a%20b', '/api/v1/templates?name=x%2Fy', '/health']) {
      expect(isIngressUrl(url)).toBe(false);
      expect(redactIngressPath(url)).toBe(url);
    }
  });
});

describe('F-02: the request serializer decides on originalUrl as well as url', () => {
  /** A pino-std-serializers-shaped request with a non-enumerable `raw`, as pino-http wraps it. */
  function serialized(url: string, raw: { originalUrl?: string; url?: string }) {
    const req = {
      id: 'req-1',
      method: 'POST',
      url,
      query: { token: KEY },
      params: { providerKey: KEY },
      headers: { 'content-type': 'application/json', authorization: `Bearer ${KEY}` },
      remoteAddress: '127.0.0.1',
      remotePort: 1,
    };
    Object.defineProperty(req, 'raw', { value: raw, enumerable: false });
    return req;
  }

  it('a router-rewritten url with an ingress originalUrl is logged as the fixed template', () => {
    const out = serializeRequest(
      serialized('/providers/x', { originalUrl: `/api/v1/webhooks/providers/${KEY}?t=${KEY}` }),
    );
    expect(out.url).toBe('/api/v1/webhooks/providers/:providerKey');
    expect(out).not.toHaveProperty('query');
    expect(out).not.toHaveProperty('params');
    expect(JSON.stringify(out)).not.toContain(KEY);
  });

  it('an ingress raw url (no originalUrl) is redacted too', () => {
    const out = serializeRequest(serialized('/', { url: `/api/v1/webhooks/providers/${KEY}` }));
    expect(JSON.stringify(out)).not.toContain(KEY);
  });

  it('a non-ingress request keeps its url, query and params', () => {
    const out = serializeRequest(
      serialized('/api/v1/contacts', { originalUrl: '/api/v1/contacts' }),
    );
    expect(out.url).toBe('/api/v1/contacts');
    expect(out).toHaveProperty('query');
    expect(out).toHaveProperty('params');
  });
});

describe('F-03: a Redis failure on the ingress logs the class name and code, never the message', () => {
  it('the warning carries no input-derived text from the error', async () => {
    const config = {
      redis: { keyPrefix: 'acc-test' },
      delivery: {
        rateLimit: { windowSeconds: 60, globalMax: 1, ipMax: 1, providerMax: 1, providerIpMax: 1 },
      },
    } as unknown as AppConfigService;
    const failure = Object.assign(
      new Error(`connection to redis failed for key ${KEY} from 203.0.113.9`),
      {
        code: 'ECONNREFUSED',
      },
    );
    const redis = {
      pipeline: () => {
        const p = {
          incr: () => p,
          expire: () => p,
          ttl: () => p,
          exec: () => Promise.reject(failure),
        };
        return p;
      },
    } as unknown as Redis;
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    try {
      const limiter = new WebhookRateLimiter(config, redis);
      await expect(limiter.beforeResolution('203.0.113.9')).resolves.toEqual({ allowed: true });
      expect(warn).toHaveBeenCalledTimes(1);
      const line = JSON.stringify(warn.mock.calls[0]);
      expect(line).toContain('Error ECONNREFUSED');
      expect(line).not.toContain(KEY);
      expect(line).not.toContain('203.0.113.9');
      expect(line).not.toContain('connection to redis failed');
    } finally {
      warn.mockRestore();
    }
  });
});
