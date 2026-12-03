/**
 * Webhook log-redaction remediation (G-1..G-5; design WEBHOOK-REDACTION-DESIGN §4.3 and AC-2,
 * 29-Nov-2026) — pins that fail when a redaction control is weakened.
 *
 *  - nginx: no `log_format` in `deploy/nginx/*.conf` may record the raw request line, a body,
 *    the query string, a cookie, an argument, a Basic-auth user or any request header other
 *    than Referer and User-Agent; the server-level directives (G-4) stay as shipped.
 *  - AC-2: the QA runbook installs exactly the shipped server-level directives and ingress
 *    locations (G-2).
 *  - pino: the header allow-lists hold no credential- or identity-bearing name, the ingress
 *    allow-list is exactly the design's three names, and the redact list is not reduced (G-1).
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  LOGGED_INGRESS_REQUEST_HEADERS,
  LOGGED_REQUEST_HEADERS,
  LOGGED_RESPONSE_HEADERS,
  REDACTED_PATHS,
} from './pino-http-options';

const ROOT = join(__dirname, '..', '..', '..', '..');
const NGINX_DIR = join(ROOT, 'deploy', 'nginx');
const SHIPPED = join(NGINX_DIR, 'acc-webhook-ingress-redaction.conf');
const RUNBOOK = join(ROOT, 'docs', 'qa', 'INTERNAL_QA_DEPLOYMENT.md');

/** Every `log_format name ...;` statement (they span lines), comments stripped. */
function logFormats(conf: string): { name: string; body: string }[] {
  const code = conf
    .split('\n')
    .map((line) => (line.trimStart().startsWith('#') ? '' : line))
    .join('\n');
  return [...code.matchAll(/\blog_format\s+(\S+)\s+([^;]*);/g)].map((m) => ({
    name: m[1]!,
    body: m[2]!,
  }));
}

/** The commented block between `# BEGIN <name>` and `# END <name>`, uncommented. */
function shippedBlock(conf: string, name: string): string[] {
  const lines = conf.split('\n');
  const start = lines.indexOf(`# BEGIN ${name}`);
  const end = lines.indexOf(`# END ${name}`);
  expect([name, start >= 0 && end > start]).toEqual([name, true]);
  return lines.slice(start + 1, end).map((line) => line.replace(/^# ?/, ''));
}

/** The directive lines of a block: comment lines dropped, trailing comments and space trimmed. */
function directives(block: string[]): string[] {
  return block
    .map((line) => line.replace(/\s+#.*$/, '').trim())
    .filter((line) => line.length > 0 && !line.startsWith('#'));
}

describe('nginx log formats never record request input (design §4.3)', () => {
  const files = readdirSync(NGINX_DIR).filter((f) => f.endsWith('.conf'));

  it('there is at least the shipped configuration, with its three formats', () => {
    expect(files).toContain('acc-webhook-ingress-redaction.conf');
    expect(logFormats(readFileSync(SHIPPED, 'utf8')).map((f) => f.name)).toEqual([
      'acc_redacted',
      'acc_ingress_header',
      'acc_ingress_key',
    ]);
  });

  it.each(files)('%s: no forbidden variable in any log_format', (file) => {
    for (const { name, body } of logFormats(readFileSync(join(NGINX_DIR, file), 'utf8'))) {
      const forbidden = [
        /\$request(?![_a-z])/, // the raw request line
        /\$request_uri\b/,
        /\$request_body\b/,
        /\$args\b/,
        /\$query_string\b/,
        /\$arg_/,
        /\$cookie_/,
        /\$remote_user\b/,
        /\$uri\b/,
        /\$http_(?!referer\b|user_agent\b)/,
      ];
      for (const pattern of forbidden) {
        expect([file, name, String(pattern), pattern.test(body)]).toEqual([
          file,
          name,
          String(pattern),
          false,
        ]);
      }
    }
  });

  it('the ingress formats log a constant request field, not even the redacted URI', () => {
    const formats = logFormats(readFileSync(SHIPPED, 'utf8'));
    for (const name of ['acc_ingress_header', 'acc_ingress_key']) {
      const body = formats.find((f) => f.name === name)!.body;
      expect(body).not.toMatch(/\$acc_redacted_request_uri|\$http_referer/);
    }
  });

  it('G-4: the server-level directives are the redacted format and the `error` level', () => {
    expect(
      directives(shippedBlock(readFileSync(SHIPPED, 'utf8'), 'acc-od19-server-level')),
    ).toEqual([
      'access_log /var/log/nginx/access.log acc_redacted;',
      'error_log  /var/log/nginx/error.log error;',
    ]);
  });

  it('G-5: the ingress locations match case-insensitively and keep their error log at crit', () => {
    const locations = directives(
      shippedBlock(readFileSync(SHIPPED, 'utf8'), 'acc-od19-ingress-locations'),
    ).filter((line) => line.startsWith('location'));
    expect(locations).toHaveLength(3);
    for (const location of locations) expect(location).toMatch(/^location ~\* /);
    const crit = directives(
      shippedBlock(readFileSync(SHIPPED, 'utf8'), 'acc-od19-ingress-locations'),
    ).filter((line) => line.startsWith('error_log'));
    expect(crit).toEqual(Array(3).fill('error_log  /var/log/nginx/error.log crit;'));
  });

  it('WR-2: backslash spellings are refused by the catch-all location and masked by the map', () => {
    // nginx does not treat `\` as a path separator; `%5C` decodes to `\` in `$uri`. Behaviour is
    // proven by verify-webhook-redaction.sh P-11; this pins the two rules it depends on.
    const conf = readFileSync(SHIPPED, 'utf8');
    const catchAll = directives(shippedBlock(conf, 'acc-od19-ingress-locations')).filter((line) =>
      line.startsWith('location ~* ^/api/(?:.*/)?'),
    );
    expect(catchAll).toEqual(['location ~* ^/api/(?:.*/)?(?:webhooks?(?:/|$)|.*%|.*\\x5c) {']);
    expect(conf).toContain('"~^[^?# ]*\\x5c"');
  });
});

describe('AC-2: the QA runbook installs the shipped rules (G-2)', () => {
  it('every shipped server-level and location directive appears in the runbook, in order', () => {
    const conf = readFileSync(SHIPPED, 'utf8');
    const runbook = readFileSync(RUNBOOK, 'utf8')
      .split('\n')
      .map((line) => line.trim());
    const expected = [
      ...directives(shippedBlock(conf, 'acc-od19-server-level')),
      ...directives(shippedBlock(conf, 'acc-od19-ingress-locations')),
    ];
    let cursor = 0;
    for (const line of expected) {
      const found = runbook.indexOf(line, cursor);
      expect([line, found >= 0]).toEqual([line, true]);
      cursor = found + 1;
    }
  });

  it('the runbook no longer installs the old location that missed the header form', () => {
    expect(readFileSync(RUNBOOK, 'utf8')).not.toContain('location ~ ^/api/v1/webhooks/providers/');
  });
});

describe('pino: header allow-lists and the redact list (G-1)', () => {
  const SENSITIVE = /auth|cookie|key|sig|token|secret|session|forwarded|real-ip|csrf|password/i;

  it('no allow-list holds a credential- or identity-bearing header name', () => {
    for (const name of [
      ...LOGGED_REQUEST_HEADERS,
      ...LOGGED_INGRESS_REQUEST_HEADERS,
      ...LOGGED_RESPONSE_HEADERS,
    ]) {
      expect([name, SENSITIVE.test(name)]).toEqual([name, false]);
    }
  });

  it('the ingress allow-list is exactly the design’s three names', () => {
    expect([...LOGGED_INGRESS_REQUEST_HEADERS].sort()).toEqual([
      'content-length',
      'content-type',
      'user-agent',
    ]);
  });

  it('the allow-lists cannot be changed at run time', () => {
    for (const list of [
      LOGGED_REQUEST_HEADERS,
      LOGGED_INGRESS_REQUEST_HEADERS,
      LOGGED_RESPONSE_HEADERS,
    ]) {
      expect(Object.isFrozen(list)).toBe(true);
    }
  });

  it('the redact list still covers every credential path it covered before G-1', () => {
    expect(REDACTED_PATHS).toEqual(
      expect.arrayContaining([
        'req.headers.authorization',
        'req.headers.cookie',
        'req.headers["x-api-key"]',
        'req.headers["proxy-authorization"]',
        'req.headers["x-acc-webhook-ingress-key"]',
        'headers["x-acc-webhook-ingress-key"]',
        '*.headers["x-acc-webhook-ingress-key"]',
        'res.headers["set-cookie"]',
        'password',
        'secret',
        'apiKey',
        'accessToken',
        'refreshToken',
        '*.password',
        '*.secret',
      ]),
    );
  });
});
