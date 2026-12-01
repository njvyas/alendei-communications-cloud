/**
 * Release 1 (CTO decision G-1, 28-Nov-2026): `RELEASE_MESSAGING_DISABLED`.
 *
 * - The interceptor refuses exactly the marked routes, only when the flag is on, with 409
 *   `MESSAGING_NOT_AVAILABLE`, before the handler runs.
 * - Structure: the guarded set is exactly the routes that can send a message, activate a provider
 *   for sending or start outbound automation, and the interceptor is registered globally.
 * - Configuration: the flag defaults to off; on, startup refuses any sending or execution loop.
 * The HTTP behaviour (401 before 409, nothing written) is in test/release-messaging-disabled.int-spec.ts.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { HttpStatus, type CallHandler, type ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ERROR_CODES } from '@acc/contracts';
import { of } from 'rxjs';

import type { AppConfigService } from '../../config/app-config.service';
import { ConfigurationError, releaseMessagingProblems, validateEnv } from '../../config/env.schema';
import { AppException } from '../errors/app.exception';
import {
  RELEASE_MESSAGING_GUARDED,
  ReleaseMessagingGuarded,
  ReleaseMessagingInterceptor,
} from './release-messaging';

const ROOT = join(__dirname, '..', '..', '..', '..', '..');
const SRC = join(ROOT, 'apps/api/src');
const code = (path: string): string =>
  readFileSync(path, 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:'"`])\/\/.*$/gm, '$1');
const sources = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sources(path);
    return path.endsWith('.ts') && !/\.spec\.ts$/.test(path) ? [path] : [];
  });

class Probe {
  @ReleaseMessagingGuarded()
  guarded(): string {
    return 'ran';
  }

  open(): string {
    return 'ran';
  }
}

const contextFor = (handler: () => unknown) =>
  ({ getHandler: () => handler, getClass: () => Probe }) as unknown as ExecutionContext;
const interceptor = (messagingDisabled: boolean) =>
  new ReleaseMessagingInterceptor(new Reflector(), {
    release: { messagingDisabled },
  } as unknown as AppConfigService);

describe('Release 1 G-1: ReleaseMessagingInterceptor', () => {
  const next: CallHandler = { handle: () => of('ran') };

  it('flag on + guarded route: 409 MESSAGING_NOT_AVAILABLE, the handler is not reached', () => {
    let handled = false;
    const tracking: CallHandler = {
      handle: () => {
        handled = true;
        return of('ran');
      },
    };
    let thrown: unknown;
    try {
      interceptor(true).intercept(contextFor(Probe.prototype.guarded), tracking);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(AppException);
    expect((thrown as AppException).getStatus()).toBe(HttpStatus.CONFLICT);
    expect((thrown as AppException).code).toBe(ERROR_CODES.MESSAGING_NOT_AVAILABLE);
    expect((thrown as AppException).retryable).toBe(false);
    expect(handled).toBe(false);
  });

  it('flag on + unguarded route: passes through', (done) => {
    interceptor(true)
      .intercept(contextFor(Probe.prototype.open), next)
      .subscribe((v) => {
        expect(v).toBe('ran');
        done();
      });
  });

  it('flag off + guarded route: passes through (development and tests unchanged)', (done) => {
    interceptor(false)
      .intercept(contextFor(Probe.prototype.guarded), next)
      .subscribe((v) => {
        expect(v).toBe('ran');
        done();
      });
  });

  it('the decorator sets the metadata the interceptor reads', () => {
    expect(new Reflector().get(RELEASE_MESSAGING_GUARDED, Probe.prototype.guarded)).toBe(true);
    expect(new Reflector().get(RELEASE_MESSAGING_GUARDED, Probe.prototype.open)).toBeUndefined();
  });
});

describe('Release 1 G-1: structure', () => {
  it('the guarded routes are exactly the sending, provider-activation and outbound-execution routes', () => {
    const guarded = sources(SRC).flatMap((path) => {
      const text = code(path);
      return [...text.matchAll(/@ReleaseMessagingGuarded\(\)[\s\S]*?async\s+(\w+)\s*\(/g)].map(
        (m) => `${relative(SRC, path)}#${m[1]}`,
      );
    });
    expect(guarded.sort()).toEqual(
      [
        'automation/automation-controls.controller.ts#resume',
        'campaigns/campaigns.controller.ts#dispatch',
        'campaigns/campaigns.controller.ts#resume',
        'campaigns/campaigns.controller.ts#schedule',
        'journeys/journey-executions.controller.ts#enrol',
        'journeys/journeys.controller.ts#activate',
        'journeys/journeys.controller.ts#resume',
        'messages/messages.controller.ts#send',
        'providers/organization-provider-assignments.controller.ts#create',
        'providers/organization-provider-assignments.controller.ts#enable',
        'providers/organization-provider-assignments.controller.ts#update',
        'providers/providers.controller.ts#create',
        'providers/providers.controller.ts#enable',
        'providers/providers.controller.ts#testSend',
      ].sort(),
    );
  });

  it('each guarded decorator sits directly under its HTTP method decorator', () => {
    for (const path of sources(SRC)) {
      const text = code(path);
      for (const m of text.matchAll(/\n(\s*)@ReleaseMessagingGuarded\(\)/g)) {
        const before = text.slice(0, m.index).split('\n').pop()!;
        const previous = text.slice(0, m.index).trimEnd().split('\n').pop()!.trim();
        expect([relative(SRC, path), before, previous]).toEqual([
          relative(SRC, path),
          before,
          expect.stringMatching(/^@(Post|Patch|Put)\(/),
        ]);
      }
    }
  });

  it('the interceptor is registered once, globally', () => {
    const module = code(join(SRC, 'app.module.ts'));
    expect(
      module.match(/provide:\s*APP_INTERCEPTOR,\s*useClass:\s*ReleaseMessagingInterceptor/g),
    ).toHaveLength(1);
    expect(
      sources(SRC)
        .filter((p) => /ReleaseMessagingInterceptor/.test(code(p)))
        .map((p) => relative(SRC, p))
        .sort(),
    ).toEqual(['app.module.ts', 'common/release/release-messaging.ts']);
  });
});

describe('Release 1 G-1: configuration', () => {
  const MINIMAL_ENV = {
    DATABASE_URL: 'postgres://acc_app:pw@localhost:5432/acc',
    DATABASE_AUTH_URL: 'postgres://acc_auth:pw@localhost:5432/acc',
    REDIS_URL: 'redis://localhost:6379',
    KAFKA_BROKERS: 'localhost:19092',
    AUTH_JWT_SECRET_REF: 'env:ACC_DEV_JWT_SECRET',
  } as const;

  it('defaults to off', () => {
    expect(validateEnv({ ...MINIMAL_ENV }).RELEASE_MESSAGING_DISABLED).toBe(false);
  });

  it('on, with the dispatch loop at its default (on): startup is refused, naming DISPATCH_WORKER_ENABLED', () => {
    expect(() => validateEnv({ ...MINIMAL_ENV, RELEASE_MESSAGING_DISABLED: 'true' })).toThrow(
      ConfigurationError,
    );
    expect(() => validateEnv({ ...MINIMAL_ENV, RELEASE_MESSAGING_DISABLED: 'true' })).toThrow(
      /DISPATCH_WORKER_ENABLED=true contradicts RELEASE_MESSAGING_DISABLED=true/,
    );
  });

  it('on, with the dispatch loop off: accepted', () => {
    const env = validateEnv({
      ...MINIMAL_ENV,
      RELEASE_MESSAGING_DISABLED: 'true',
      DISPATCH_WORKER_ENABLED: 'false',
    });
    expect(env.RELEASE_MESSAGING_DISABLED).toBe(true);
    expect(env.DISPATCH_WORKER_ENABLED).toBe(false);
  });

  it.each([
    'DISPATCH_WORKER_ENABLED',
    'CAMPAIGN_DISPATCH_ENABLED',
    'JOURNEY_RUNNER_ENABLED',
  ] as const)('on, with %s on: refused, naming it', (name) => {
    const env = {
      RELEASE_MESSAGING_DISABLED: true,
      DISPATCH_WORKER_ENABLED: false,
      CAMPAIGN_DISPATCH_ENABLED: false,
      JOURNEY_RUNNER_ENABLED: false,
      [name]: true,
    } as unknown as Parameters<typeof releaseMessagingProblems>[0];
    expect(releaseMessagingProblems(env)).toEqual([
      expect.stringMatching(
        new RegExp(`^${name}=true contradicts RELEASE_MESSAGING_DISABLED=true`),
      ),
    ]);
  });

  // Gemini F-04: the startup matrix. Release hosts (staging, production) must state the flag;
  // production must keep it on; development and test keep the old default (off).
  const STAGING_BASE = {
    ...MINIMAL_ENV,
    APP_ENV: 'staging',
    DATABASE_DISPATCH_PASSWORD: 'a-staging-dispatch-credential',
    // D5/E: a release host states its SMS segment ceiling explicitly.
    SMS_MAX_SEGMENTS: '1',
  };
  const PRODUCTION_BASE = {
    ...MINIMAL_ENV,
    APP_ENV: 'production',
    SECRETS_BACKEND: 'vault',
    CORS_ORIGINS: 'https://console.example.com',
    LOG_PRETTY: 'false',
    DATABASE_SSL: 'true',
    TRUSTED_PROXY_HOPS: '1',
    DATABASE_DISPATCH_PASSWORD: 'a-production-dispatch-credential',
    SMS_MAX_SEGMENTS: '1',
  };
  const problemsOf = (raw: Record<string, unknown>): string[] => {
    try {
      validateEnv(raw);
      return [];
    } catch (error) {
      return [...(error as ConfigurationError).problems];
    }
  };
  const mentions = (problems: string[], needle: string) => problems.some((p) => p.includes(needle));

  it.each([
    ['development', undefined, true],
    ['test', undefined, true],
  ] as const)('APP_ENV=%s with the flag unset starts (default off)', (appEnv, _flag, ok) => {
    const env = validateEnv({
      ...MINIMAL_ENV,
      APP_ENV: appEnv,
      NODE_ENV: appEnv === 'test' ? 'test' : 'development',
    });
    expect(env.RELEASE_MESSAGING_DISABLED).toBe(false);
    expect(ok).toBe(true);
  });

  it.each(['staging', 'production'] as const)(
    'APP_ENV=%s with the flag unset is refused (must be explicit); an empty value is refused by the schema',
    (appEnv) => {
      const base = {
        ...(appEnv === 'staging' ? STAGING_BASE : PRODUCTION_BASE),
        DISPATCH_WORKER_ENABLED: 'false',
      };
      expect(
        mentions(
          problemsOf(base),
          `RELEASE_MESSAGING_DISABLED must be set explicitly when APP_ENV=${appEnv}`,
        ),
      ).toBe(true);
      expect(
        mentions(
          problemsOf({ ...base, RELEASE_MESSAGING_DISABLED: '' }),
          'RELEASE_MESSAGING_DISABLED: Invalid option',
        ),
      ).toBe(true);
    },
  );

  it('APP_ENV=production with the flag false is refused (Release 1)', () => {
    expect(
      mentions(
        problemsOf({ ...PRODUCTION_BASE, RELEASE_MESSAGING_DISABLED: 'false' }),
        'RELEASE_MESSAGING_DISABLED=false is refused when APP_ENV=production',
      ),
    ).toBe(true);
  });

  it('APP_ENV=staging with the flag explicitly false starts (QA may test either posture)', () => {
    expect(problemsOf({ ...STAGING_BASE, RELEASE_MESSAGING_DISABLED: 'false' })).toEqual([]);
  });

  it.each(['staging', 'production'] as const)(
    'APP_ENV=%s with the flag true: refused while the dispatch loop is at its default; starts with it off',
    (appEnv) => {
      const base = appEnv === 'staging' ? STAGING_BASE : PRODUCTION_BASE;
      expect(
        mentions(
          problemsOf({ ...base, RELEASE_MESSAGING_DISABLED: 'true' }),
          'DISPATCH_WORKER_ENABLED=true contradicts',
        ),
      ).toBe(true);
      expect(
        problemsOf({
          ...base,
          RELEASE_MESSAGING_DISABLED: 'true',
          DISPATCH_WORKER_ENABLED: 'false',
        }),
      ).toEqual([]);
    },
  );

  it('off: never refuses, whatever else is on', () => {
    expect(
      releaseMessagingProblems({
        RELEASE_MESSAGING_DISABLED: false,
        DISPATCH_WORKER_ENABLED: true,
        CAMPAIGN_DISPATCH_ENABLED: true,
        JOURNEY_RUNNER_ENABLED: true,
      } as unknown as Parameters<typeof releaseMessagingProblems>[0]),
    ).toEqual([]);
  });
});
