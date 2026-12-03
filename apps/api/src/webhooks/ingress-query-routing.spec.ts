/**
 * WR-1 (independent review of PR #122, 03-Dec-2026): the ingress route patterns allow an
 * optional query string, so they also matched text INSIDE a query string. An ordinary request
 * such as `GET /api/v1/contacts?next=/webhooks/providers` was treated as an ingress request
 * (uniform 404, or its body kept raw), and a URL-form request whose query ended in
 * `/webhooks/providers` was labelled as the header form. Routing and labelling now decide on
 * the path only; redaction still tests the full URL, so it can only over-redact.
 */
import { PassThrough } from 'node:stream';

import type { INestApplication } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';

import type { AppConfigService } from '../config/app-config.service';
import {
  INGRESS_ROUTE_TEMPLATE,
  redactIngressPath,
  redactIngressSpan,
  requestPathOnly,
} from './ingress-path';
import { configureWebhookBodyParsing } from './webhook-body-parsing';

type Middleware = (request: Request, response: Response, next: NextFunction) => void;

/** The middleware `configureWebhookBodyParsing` installs, with no Nest application around it. */
function middleware(): Middleware {
  let installed: Middleware | undefined;
  const app = {
    use: (fn: Middleware) => {
      installed = fn;
    },
    get: () => {
      throw new Error('no metrics in this test');
    },
  } as unknown as INestApplication;
  const config = { delivery: { maxBodyBytes: 65_536 } } as unknown as AppConfigService;
  configureWebhookBodyParsing(app, config);
  return installed!;
}

/** A request stream with the given method, URL and body. */
function fakeRequest(method: string, originalUrl: string, body = ''): Request {
  const stream = new PassThrough();
  Object.assign(stream, { method, originalUrl, url: originalUrl, headers: {} });
  stream.end(body);
  return stream as unknown as Request;
}

function fakeResponse() {
  const response = { status: jest.fn(), json: jest.fn() };
  response.status.mockReturnValue(response);
  return response;
}

/** Runs the middleware; resolves with whether `next` ran and what the response received. */
async function run(method: string, url: string, body = '') {
  const request = fakeRequest(method, url, body);
  const response = fakeResponse();
  const next = await new Promise<boolean>((resolve) => {
    response.json.mockImplementation(() => resolve(false));
    middleware()(request, response as unknown as Response, () => resolve(true));
  });
  return { next, status: response.status.mock.calls[0]?.[0] as number | undefined, request };
}

describe('requestPathOnly', () => {
  it.each([
    ['/api/v1/contacts?next=/webhooks/providers', '/api/v1/contacts'],
    ['/api/v1/webhooks/providers/k?next=/webhooks/providers', '/api/v1/webhooks/providers/k'],
    ['/api/v1/webhooks/providers#/webhooks/providers/x', '/api/v1/webhooks/providers'],
    ['/api/v1/contacts', '/api/v1/contacts'],
  ])('%s → %s', (url, path) => {
    expect(requestPathOnly(url)).toBe(path);
  });
});

describe('WR-1: a query string never routes an ordinary request into the ingress', () => {
  it.each([
    ['GET', '/api/v1/contacts?next=/webhooks/providers'],
    ['GET', '/api/v1/contacts?next=/webhooks/providers/x'],
    ['DELETE', '/api/v1/contacts/1?back=%2Fwebhooks%2Fproviders'],
  ])('%s %s is passed on, not refused', async (method, url) => {
    const result = await run(method, url);
    expect(result).toMatchObject({ next: true, status: undefined });
  });

  it.each([
    '/api/v1/contacts?next=/webhooks/providers',
    '/api/v1/contacts?next=/webhooks/providers/x',
  ])('POST %s keeps its body for the normal JSON parser', async (url) => {
    const result = await run('POST', url, '{"a":1}');
    expect(result.next).toBe(true);
    expect(Buffer.isBuffer(result.request.body)).toBe(false);
    expect((result.request as Request & { _body?: boolean })._body).toBeUndefined();
  });

  it('an ingress URL-form POST with such a query is still read raw (the route is unchanged)', async () => {
    const result = await run('POST', '/api/v1/webhooks/providers/k?next=/webhooks/providers', 'x');
    expect(result.next).toBe(true);
    expect(Buffer.isBuffer(result.request.body)).toBe(true);
  });

  it('a header-form POST with such a query is still read raw', async () => {
    const result = await run('POST', '/api/v1/webhooks/providers?next=/webhooks/providers', 'x');
    expect(result.next).toBe(true);
    expect(Buffer.isBuffer(result.request.body)).toBe(true);
  });

  it('an extra-segment ingress POST with such a query is still refused with the uniform 404', async () => {
    const result = await run(
      'POST',
      '/api/v1/webhooks/providers/k/x?next=/webhooks/providers',
      'x',
    );
    expect(result).toMatchObject({ next: false, status: 404 });
  });

  it('a GET on the ingress path is still refused with the uniform 404 (control)', async () => {
    const result = await run('GET', '/api/v1/webhooks/providers/k');
    expect(result).toMatchObject({ next: false, status: 404 });
  });
});

describe('WR-1: labels and redaction', () => {
  it('a URL-form request whose query ends in /webhooks/providers is labelled as the URL form', () => {
    const attributes: Record<string, string> = {};
    redactIngressSpan(
      { setAttribute: (k, v) => (attributes[k] = v), updateName: () => undefined },
      { url: '/api/v1/webhooks/providers/k?next=/webhooks/providers', method: 'POST' },
    );
    expect(attributes['http.route']).toBe(INGRESS_ROUTE_TEMPLATE);
  });

  // Review of e0d228c, F-1: the header-form test on the FULL URL made a URL-form request whose
  // query or fragment ends in `/webhooks/providers` look like the header form, so its path was
  // returned with the key in it.
  const SENTINEL = 'wr1-key-sentinel-7f3a';
  it.each([
    `/api/v1/webhooks/providers/${SENTINEL}?next=/webhooks/providers`,
    `/api/v1/webhooks/providers/${SENTINEL}?next=/webhooks/providers/`,
    `/api/v1/webhooks/providers/${SENTINEL}#/webhooks/providers`,
    `/API/V1/WEBHOOKS/PROVIDERS/${SENTINEL}?n=/WEBHOOKS/PROVIDERS`,
  ])('the key never survives redaction: %s', (url) => {
    const redacted = redactIngressPath(url);
    expect(redacted).not.toContain(SENTINEL);
    expect(redacted).toMatch(/\/webhooks\/providers\/:providerKey$/i);
    const attributes: Record<string, string> = {};
    const names: string[] = [];
    redactIngressSpan(
      { setAttribute: (k, v) => (attributes[k] = v), updateName: (n) => names.push(n) },
      { url, method: 'POST' },
    );
    expect(JSON.stringify({ attributes, names })).not.toContain(SENTINEL);
    expect(attributes['http.route']).toBe(INGRESS_ROUTE_TEMPLATE);
  });

  it('redaction still tests the full URL: such a query is never logged (over-redaction)', () => {
    expect(redactIngressPath('/api/v1/contacts?next=/webhooks/providers/x')).toBe(
      '/api/v1/contacts',
    );
  });
});
