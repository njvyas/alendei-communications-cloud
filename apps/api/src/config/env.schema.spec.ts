import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import {
  ConfigurationError,
  DEVELOPMENT_DELIVERY_PASSWORD,
  DEVELOPMENT_DISPATCH_PASSWORD,
  validateEnv,
} from './env.schema';

/**
 * Configuration is a security boundary: a process that starts with invalid or
 * unsafe configuration is worse than one that refuses to start.
 */
const MINIMAL_ENV = {
  DATABASE_URL: 'postgres://acc_app:pw@localhost:5432/acc',
  DATABASE_AUTH_URL: 'postgres://acc_auth:pw@localhost:5432/acc',
  REDIS_URL: 'redis://localhost:6379',
  KAFKA_BROKERS: 'localhost:19092',
  AUTH_JWT_SECRET_REF: 'env:ACC_DEV_JWT_SECRET',
} as const;

/** Release 1 (Gemini F-04): a staging or production host states its messaging posture explicitly. */
const RELEASE_POSTURE = {
  RELEASE_MESSAGING_DISABLED: 'true',
  DISPATCH_WORKER_ENABLED: 'false',
  // D5/E: and its SMS segment ceiling.
  SMS_MAX_SEGMENTS: '1',
} as const;

describe('validateEnv', () => {
  it('accepts a minimal development environment and applies defaults', () => {
    const env = validateEnv({ ...MINIMAL_ENV });

    expect(env.APP_ENV).toBe('development');
    expect(env.API_PORT).toBe(3001);
    expect(env.API_GLOBAL_PREFIX).toBe('api/v1');
    expect(env.AUTH_WS_TICKET_TTL_SECONDS).toBe(30);
  });

  it('rejects a missing mandatory value', () => {
    const { DATABASE_URL: _omitted, ...withoutDatabase } = MINIMAL_ENV;

    expect(() => validateEnv(withoutDatabase)).toThrow(ConfigurationError);
    expect(() => validateEnv(withoutDatabase)).toThrow(/DATABASE_URL/);
  });

  it('rejects a connection string that is not PostgreSQL', () => {
    expect(() => validateEnv({ ...MINIMAL_ENV, DATABASE_URL: 'mysql://localhost/acc' })).toThrow(
      /postgres:\/\/ connection string/,
    );
  });

  it('rejects a secret reference that is not a reference', () => {
    expect(() =>
      validateEnv({ ...MINIMAL_ENV, AUTH_JWT_SECRET_REF: 'a-literal-secret-value' }),
    ).toThrow(/secret reference/);
  });

  it('rejects an out-of-range numeric value rather than clamping it', () => {
    expect(() => validateEnv({ ...MINIMAL_ENV, API_PORT: '70000' })).toThrow(ConfigurationError);
    expect(() => validateEnv({ ...MINIMAL_ENV, OTEL_TRACES_SAMPLER_RATIO: '2' })).toThrow(
      ConfigurationError,
    );
  });

  it('parses boolean and list values from their string forms', () => {
    const env = validateEnv({
      ...MINIMAL_ENV,
      METRICS_ENABLED: 'yes',
      OTEL_ENABLED: 'off',
      CORS_ORIGINS: 'http://localhost:3000, http://localhost:3005 ,',
    });

    expect(env.METRICS_ENABLED).toBe(true);
    expect(env.OTEL_ENABLED).toBe(false);
    expect(env.CORS_ORIGINS).toEqual(['http://localhost:3000', 'http://localhost:3005']);
  });

  it('runs message dispatch by default at the ADR-014 D18 settings, and can switch it off', () => {
    const env = validateEnv({ ...MINIMAL_ENV });
    expect(env.DISPATCH_WORKER_ENABLED).toBe(true);
    expect(env.DISPATCH_WORKER_POLL_INTERVAL_MS).toBe(1_000);
    expect(env.DISPATCH_WORKER_BATCH_SIZE).toBe(10);

    expect(
      validateEnv({ ...MINIMAL_ENV, DISPATCH_WORKER_ENABLED: 'false' }).DISPATCH_WORKER_ENABLED,
    ).toBe(false);
  });

  it('refuses a dispatch batch larger than its 30 s lease is sized for, and a busy-loop poll interval', () => {
    expect(() => validateEnv({ ...MINIMAL_ENV, DISPATCH_WORKER_BATCH_SIZE: '11' })).toThrow(
      ConfigurationError,
    );
    expect(() => validateEnv({ ...MINIMAL_ENV, DISPATCH_WORKER_POLL_INTERVAL_MS: '10' })).toThrow(
      ConfigurationError,
    );
  });

  it('rejects a boolean written as something unparseable', () => {
    expect(() => validateEnv({ ...MINIMAL_ENV, METRICS_ENABLED: 'maybe' })).toThrow(
      ConfigurationError,
    );
  });

  describe('dispatch credential (B3)', () => {
    const SECRET = 'a-staging-dispatch-credential';
    const STAGING = { ...MINIMAL_ENV, ...RELEASE_POSTURE, APP_ENV: 'staging' } as const;
    const PRODUCTION = {
      ...MINIMAL_ENV,
      ...RELEASE_POSTURE,
      APP_ENV: 'production',
      SECRETS_BACKEND: 'vault',
      CORS_ORIGINS: 'https://console.example.com',
      DATABASE_SSL: 'true',
      TRUSTED_PROXY_HOPS: '1',
    } as const;
    const problemsOf = (raw: Record<string, unknown>): string[] => {
      try {
        validateEnv(raw);
        return [];
      } catch (error) {
        return (error as ConfigurationError).problems as string[];
      }
    };

    it.each(['development', 'test'])(
      '%s may omit it: the local development password stands in',
      (appEnv) => {
        expect(problemsOf({ ...MINIMAL_ENV, APP_ENV: appEnv })).toEqual([]);
      },
    );

    it.each([
      ['staging', STAGING],
      ['production', PRODUCTION],
    ])('%s refuses to start without one', (_name, env) => {
      expect(problemsOf(env)).toEqual([
        expect.stringMatching(
          /DATABASE_DISPATCH_URL or DATABASE_DISPATCH_PASSWORD must be set when APP_ENV=(staging|production)/,
        ),
      ]);
    });

    it.each([
      ['staging', STAGING],
      ['production', PRODUCTION],
    ])('%s accepts a password of its own, or a URL that logs in as acc_dispatch', (_name, env) => {
      expect(problemsOf({ ...env, DATABASE_DISPATCH_PASSWORD: SECRET })).toEqual([]);
      expect(
        problemsOf({
          ...env,
          DATABASE_DISPATCH_URL: `postgres://acc_dispatch:${SECRET}@db.internal:5432/acc`,
        }),
      ).toEqual([]);
    });

    it('refuses the development password outside development and test, by either variable', () => {
      expect(
        problemsOf({ ...STAGING, DATABASE_DISPATCH_PASSWORD: DEVELOPMENT_DISPATCH_PASSWORD }),
      ).toEqual([
        expect.stringMatching(/DATABASE_DISPATCH_PASSWORD must not be the development password/),
      ]);
      expect(
        problemsOf({
          ...PRODUCTION,
          DATABASE_DISPATCH_URL: `postgres://acc_dispatch:${DEVELOPMENT_DISPATCH_PASSWORD}@db.internal/acc`,
        }),
      ).toEqual([
        expect.stringMatching(/DATABASE_DISPATCH_URL must not use the development password/),
      ]);
    });

    it('refuses a dispatch URL for another principal, or without a password', () => {
      expect(
        problemsOf({
          ...STAGING,
          DATABASE_DISPATCH_URL: `postgres://acc_app:${SECRET}@db.internal/acc`,
        }),
      ).toEqual([expect.stringMatching(/DATABASE_DISPATCH_URL must log in as acc_dispatch/)]);
      expect(
        problemsOf({
          ...STAGING,
          DATABASE_DISPATCH_URL: 'postgres://acc_dispatch@db.internal/acc',
        }),
      ).toEqual([expect.stringMatching(/DATABASE_DISPATCH_URL must carry a password/)]);
    });

    it('refuses an empty password and a non-PostgreSQL URL as invalid configuration', () => {
      expect(problemsOf({ ...STAGING, DATABASE_DISPATCH_PASSWORD: '' })).not.toEqual([]);
      expect(
        problemsOf({ ...STAGING, DATABASE_DISPATCH_URL: 'mysql://acc_dispatch:x@db/acc' }),
      ).not.toEqual([]);
    });

    it('never repeats a credential value in its messages', () => {
      const messages = [
        ...problemsOf({ ...STAGING, DATABASE_DISPATCH_PASSWORD: DEVELOPMENT_DISPATCH_PASSWORD }),
        ...problemsOf({ ...STAGING, DATABASE_DISPATCH_URL: `postgres://acc_app:${SECRET}@db/acc` }),
      ].join('\n');
      expect(messages).not.toContain(DEVELOPMENT_DISPATCH_PASSWORD);
      expect(messages).not.toContain(SECRET);
    });
  });

  describe('billing enforcement (Phase 7 PR 7-4, owner decision D-74-4)', () => {
    const problemsOf = (raw: Record<string, unknown>): string[] => {
      try {
        validateEnv(raw);
        return [];
      } catch (error) {
        return (error as ConfigurationError).problems as string[];
      }
    };

    it('is off by default', () => {
      expect(validateEnv(MINIMAL_ENV).BILLING_ENFORCEMENT_ENABLED).toBe(false);
    });

    it('is permitted only when both NODE_ENV and APP_ENV are test', () => {
      const env = validateEnv({
        ...MINIMAL_ENV,
        NODE_ENV: 'test',
        APP_ENV: 'test',
        BILLING_ENFORCEMENT_ENABLED: 'true',
      });
      expect(env.BILLING_ENFORCEMENT_ENABLED).toBe(true);
    });

    it.each([
      ['development', 'development'],
      ['test', 'development'],
      ['development', 'test'],
      ['production', 'test'],
      ['production', 'staging'],
      ['production', 'production'],
    ])('refuses startup with NODE_ENV=%s APP_ENV=%s', (nodeEnv, appEnv) => {
      const problems = problemsOf({
        ...MINIMAL_ENV,
        NODE_ENV: nodeEnv,
        APP_ENV: appEnv,
        BILLING_ENFORCEMENT_ENABLED: 'true',
        DATABASE_DISPATCH_PASSWORD: 'a-non-development-dispatch-credential',
      });
      expect(
        problems.some((p) => p.startsWith('BILLING_ENFORCEMENT_ENABLED=true is refused')),
      ).toBe(true);
    });

    it('an explicit false is accepted anywhere', () => {
      expect(
        problemsOf({
          ...MINIMAL_ENV,
          ...RELEASE_POSTURE,
          APP_ENV: 'staging',
          DATABASE_DISPATCH_PASSWORD: 'a-non-development-dispatch-credential',
          BILLING_ENFORCEMENT_ENABLED: 'false',
        }),
      ).toEqual([]);
    });
  });

  describe('JOURNEY_RUNNER_ENABLED (Phase 8C PR 8C-3)', () => {
    const JOURNEY_URL = 'postgres://acc_journey:not-a-dev-secret@db.internal:5432/acc';
    const problemsOf = (raw: Record<string, unknown>): string[] => {
      try {
        validateEnv(raw);
        return [];
      } catch (error) {
        return (error as ConfigurationError).problems as string[];
      }
    };

    it('is off by default, with the handover defaults', () => {
      const env = validateEnv(MINIMAL_ENV);
      expect(env.JOURNEY_RUNNER_ENABLED).toBe(false);
      expect(env.DATABASE_JOURNEY_URL).toBeUndefined();
      expect([
        env.JOURNEY_RUNNER_POLL_INTERVAL_MS,
        env.JOURNEY_RUNNER_BATCH_SIZE,
        env.JOURNEY_RUNNER_PER_ORG_LIMIT,
        env.JOURNEY_RUNNER_LEASE_SECONDS,
      ]).toEqual([1000, 10, 5, 30]);
    });

    it('is permitted only in tests (NODE_ENV and APP_ENV test) with an explicit DATABASE_JOURNEY_URL', () => {
      const env = validateEnv({
        ...MINIMAL_ENV,
        NODE_ENV: 'test',
        APP_ENV: 'test',
        JOURNEY_RUNNER_ENABLED: 'true',
        DATABASE_JOURNEY_URL: JOURNEY_URL,
      });
      expect(env.JOURNEY_RUNNER_ENABLED).toBe(true);
      const noUrl = problemsOf({
        ...MINIMAL_ENV,
        NODE_ENV: 'test',
        APP_ENV: 'test',
        JOURNEY_RUNNER_ENABLED: 'true',
      });
      expect(noUrl).toContain('DATABASE_JOURNEY_URL must be set when JOURNEY_RUNNER_ENABLED=true');
    });

    it.each([
      ['development', 'development'],
      ['test', 'development'],
      ['development', 'test'],
      ['production', 'test'],
      ['production', 'staging'],
      ['production', 'production'],
    ])('refuses startup with NODE_ENV=%s APP_ENV=%s, even with a URL', (nodeEnv, appEnv) => {
      const problems = problemsOf({
        ...MINIMAL_ENV,
        NODE_ENV: nodeEnv,
        APP_ENV: appEnv,
        JOURNEY_RUNNER_ENABLED: 'true',
        DATABASE_JOURNEY_URL: JOURNEY_URL,
        DATABASE_DISPATCH_PASSWORD: 'a-non-development-dispatch-credential',
      });
      expect(problems.some((p) => p.startsWith('JOURNEY_RUNNER_ENABLED=true is refused'))).toBe(
        true,
      );
    });
  });

  describe('CAMPAIGN_DISPATCH_ENABLED (Phase 8B PR 8B-3b, OD-8B3-4)', () => {
    const CAMPAIGN_URL = 'postgres://acc_campaign:not-a-dev-secret@db.internal:5432/acc';
    const problemsOf = (raw: Record<string, unknown>): string[] => {
      try {
        validateEnv(raw);
        return [];
      } catch (error) {
        return (error as ConfigurationError).problems as string[];
      }
    };
    const enabledInTests = {
      ...MINIMAL_ENV,
      NODE_ENV: 'test',
      APP_ENV: 'test',
      CAMPAIGN_DISPATCH_ENABLED: 'true',
      BILLING_ENFORCEMENT_ENABLED: 'true',
      DATABASE_CAMPAIGN_URL: CAMPAIGN_URL,
    };

    it('is off by default, with no executor URL and the [P] defaults', () => {
      const env = validateEnv(MINIMAL_ENV);
      expect(env.CAMPAIGN_DISPATCH_ENABLED).toBe(false);
      expect(env.DATABASE_CAMPAIGN_URL).toBeUndefined();
      expect([
        env.CAMPAIGN_DISPATCH_POLL_INTERVAL_MS,
        env.CAMPAIGN_DISPATCH_BATCH_SIZE,
        env.CAMPAIGN_DISPATCH_PER_ORG_LIMIT,
        env.CAMPAIGN_DISPATCH_LEASE_SECONDS,
      ]).toEqual([1000, 5, 2, 30]);
    });

    it('is permitted only in tests, with billing enforcement and an explicit DATABASE_CAMPAIGN_URL', () => {
      expect(validateEnv(enabledInTests).CAMPAIGN_DISPATCH_ENABLED).toBe(true);
      const { DATABASE_CAMPAIGN_URL: _url, ...noUrl } = enabledInTests;
      expect(problemsOf(noUrl)).toContain(
        'DATABASE_CAMPAIGN_URL must be set when CAMPAIGN_DISPATCH_ENABLED=true',
      );
    });

    it('requires billing enforcement in every environment, tests included', () => {
      const problems = problemsOf({ ...enabledInTests, BILLING_ENFORCEMENT_ENABLED: 'false' });
      expect(
        problems.some((p) =>
          p.startsWith('CAMPAIGN_DISPATCH_ENABLED=true requires BILLING_ENFORCEMENT_ENABLED=true'),
        ),
      ).toBe(true);
    });

    it.each([
      ['development', 'development'],
      ['test', 'development'],
      ['development', 'test'],
      ['production', 'test'],
      ['production', 'staging'],
      ['production', 'production'],
    ])(
      'refuses startup with NODE_ENV=%s APP_ENV=%s, even with enforcement and a URL',
      (nodeEnv, appEnv) => {
        const problems = problemsOf({
          ...enabledInTests,
          NODE_ENV: nodeEnv,
          APP_ENV: appEnv,
          DATABASE_DISPATCH_PASSWORD: 'a-non-development-dispatch-credential',
        });
        expect(
          problems.some((p) => p.startsWith('CAMPAIGN_DISPATCH_ENABLED=true is refused')),
        ).toBe(true);
      },
    );
  });

  describe('JOURNEY_EVENT_INTAKE_ENABLED / JOURNEY_SCHEDULER_ENABLED (Phase 8C PR 8C-4)', () => {
    const problemsOf = (raw: Record<string, unknown>): string[] => {
      try {
        validateEnv(raw);
        return [];
      } catch (error) {
        return (error as ConfigurationError).problems as string[];
      }
    };
    const runner = {
      JOURNEY_RUNNER_ENABLED: 'true',
      DATABASE_JOURNEY_URL: 'postgres://acc_journey:not-a-dev-secret@db.internal:5432/acc',
    };

    it('are off by default', () => {
      const env = validateEnv(MINIMAL_ENV);
      expect([env.JOURNEY_EVENT_INTAKE_ENABLED, env.JOURNEY_SCHEDULER_ENABLED]).toEqual([
        false,
        false,
      ]);
    });

    it.each(['JOURNEY_EVENT_INTAKE_ENABLED', 'JOURNEY_SCHEDULER_ENABLED'])(
      '%s is permitted only in tests, and only with the runner enabled',
      (flag) => {
        const env = validateEnv({
          ...MINIMAL_ENV,
          NODE_ENV: 'test',
          APP_ENV: 'test',
          ...runner,
          [flag]: 'true',
        });
        expect(env[flag as 'JOURNEY_SCHEDULER_ENABLED']).toBe(true);
        expect(
          problemsOf({ ...MINIMAL_ENV, NODE_ENV: 'test', APP_ENV: 'test', [flag]: 'true' }),
        ).toContain(`${flag}=true requires JOURNEY_RUNNER_ENABLED=true`);
        for (const [nodeEnv, appEnv] of [
          ['development', 'development'],
          ['production', 'staging'],
          ['production', 'production'],
          ['test', 'development'],
        ]) {
          const problems = problemsOf({
            ...MINIMAL_ENV,
            NODE_ENV: nodeEnv,
            APP_ENV: appEnv,
            ...runner,
            [flag]: 'true',
            DATABASE_DISPATCH_PASSWORD: 'a-non-development-dispatch-credential',
          });
          expect(problems.some((p) => p.startsWith(`${flag}=true is refused`))).toBe(true);
        }
      },
    );
  });

  describe('BILLING_DUAL_CONTROL_THRESHOLD_PAISE (Phase 7 PR 7-6c, O-2)', () => {
    it('is unset by default, and an empty value means unset', () => {
      expect(validateEnv(MINIMAL_ENV).BILLING_DUAL_CONTROL_THRESHOLD_PAISE).toBeUndefined();
      expect(
        validateEnv({ ...MINIMAL_ENV, BILLING_DUAL_CONTROL_THRESHOLD_PAISE: ' ' })
          .BILLING_DUAL_CONTROL_THRESHOLD_PAISE,
      ).toBeUndefined();
    });

    it.each([
      ['0', 0],
      ['500', 500],
    ])('accepts %s paise', (raw, value) => {
      expect(
        validateEnv({ ...MINIMAL_ENV, BILLING_DUAL_CONTROL_THRESHOLD_PAISE: raw })
          .BILLING_DUAL_CONTROL_THRESHOLD_PAISE,
      ).toBe(value);
    });

    it.each(['-1', '1.5', 'ten', '9007199254740992'])('refuses startup with %s', (raw) => {
      expect(() =>
        validateEnv({ ...MINIMAL_ENV, BILLING_DUAL_CONTROL_THRESHOLD_PAISE: raw }),
      ).toThrow(/BILLING_DUAL_CONTROL_THRESHOLD_PAISE/);
    });
  });

  describe('delivery credential (Phase 5.0, AC-GR-3)', () => {
    const SECRET = 'a-staging-delivery-credential';
    const STAGING = {
      ...MINIMAL_ENV,
      ...RELEASE_POSTURE,
      APP_ENV: 'staging',
      DATABASE_DISPATCH_PASSWORD: 'a-staging-dispatch-credential',
    } as const;
    const ENABLED = {
      ...STAGING,
      DELIVERY_WEBHOOKS_ENABLED: 'true',
      WEBHOOK_INGRESS_KEY_PEPPER_REF: 'vault:acc/webhook-ingress-pepper',
    } as const;
    const problemsOf = (raw: Record<string, unknown>): string[] => {
      try {
        validateEnv(raw);
        return [];
      } catch (error) {
        return (error as ConfigurationError).problems as string[];
      }
    };

    it('delivery-receipt ingestion is off by default', () => {
      expect(validateEnv(MINIMAL_ENV).DELIVERY_WEBHOOKS_ENABLED).toBe(false);
      expect(validateEnv(STAGING).DELIVERY_WEBHOOKS_ENABLED).toBe(false);
    });

    it('is not required while ingestion is off, in any environment', () => {
      expect(problemsOf(STAGING)).toEqual([]);
    });

    it.each(['development', 'test'])(
      '%s with ingestion on may omit it: the local development password stands in',
      (appEnv) => {
        expect(
          problemsOf({ ...MINIMAL_ENV, APP_ENV: appEnv, DELIVERY_WEBHOOKS_ENABLED: 'true' }),
        ).toEqual([]);
      },
    );

    it('PR-C: staging with ingestion on refuses to start without an ingress-key pepper reference (OD-6)', () => {
      const { WEBHOOK_INGRESS_KEY_PEPPER_REF: _pepper, ...withoutPepper } = ENABLED;
      expect(problemsOf({ ...withoutPepper, DATABASE_DELIVERY_PASSWORD: SECRET })).toEqual([
        expect.stringMatching(
          /WEBHOOK_INGRESS_KEY_PEPPER_REF must be set when APP_ENV=staging and DELIVERY_WEBHOOKS_ENABLED=true/,
        ),
      ]);
      expect(problemsOf({ ...ENABLED, DATABASE_DELIVERY_PASSWORD: SECRET })).toEqual([]);
    });

    it('PR-C: ingress defaults — 64 KiB body, 24 h rotation grace, global/IP/provider limits', () => {
      const env = validateEnv(MINIMAL_ENV);
      expect(env.WEBHOOK_MAX_BODY_BYTES).toBe(65_536);
      expect(env.WEBHOOK_KEY_ROTATION_GRACE_SECONDS).toBe(86_400);
      expect([
        env.WEBHOOK_RATE_LIMIT_WINDOW_SECONDS,
        env.WEBHOOK_RATE_LIMIT_GLOBAL_MAX,
        env.WEBHOOK_RATE_LIMIT_IP_MAX,
        env.WEBHOOK_RATE_LIMIT_PROVIDER_MAX,
        env.WEBHOOK_RATE_LIMIT_PROVIDER_IP_MAX,
      ]).toEqual([60, 6_000, 600, 3_000, 600]);
      expect(() =>
        validateEnv({ ...MINIMAL_ENV, WEBHOOK_INGRESS_KEY_PEPPER_REF: 'plain' }),
      ).toThrow(/WEBHOOK_INGRESS_KEY_PEPPER_REF/);
    });

    it('staging with ingestion on refuses to start without one', () => {
      expect(problemsOf(ENABLED)).toEqual([
        expect.stringMatching(
          /DATABASE_DELIVERY_URL or DATABASE_DELIVERY_PASSWORD must be set when APP_ENV=staging and DELIVERY_WEBHOOKS_ENABLED=true/,
        ),
      ]);
    });

    it('accepts a password or a URL that logs in as acc_delivery', () => {
      expect(problemsOf({ ...ENABLED, DATABASE_DELIVERY_PASSWORD: SECRET })).toEqual([]);
      expect(
        problemsOf({
          ...ENABLED,
          DATABASE_DELIVERY_URL: `postgres://acc_delivery:${SECRET}@db.internal:5432/acc`,
        }),
      ).toEqual([]);
    });

    it('refuses the development password, another principal, or a URL without a password', () => {
      expect(
        problemsOf({ ...ENABLED, DATABASE_DELIVERY_PASSWORD: DEVELOPMENT_DELIVERY_PASSWORD }),
      ).toEqual([
        expect.stringMatching(/DATABASE_DELIVERY_PASSWORD must not be the development password/),
      ]);
      expect(
        problemsOf({
          ...ENABLED,
          DATABASE_DELIVERY_URL: `postgres://acc_dispatch:${SECRET}@db/acc`,
        }),
      ).toEqual([expect.stringMatching(/DATABASE_DELIVERY_URL must log in as acc_delivery/)]);
      expect(
        problemsOf({
          ...ENABLED,
          DATABASE_DELIVERY_URL: 'postgres://acc_delivery@db.internal/acc',
        }),
      ).toEqual([expect.stringMatching(/DATABASE_DELIVERY_URL must carry a password/)]);
    });

    it('never echoes a credential value in a problem message', () => {
      const messages = [
        ...problemsOf({ ...ENABLED, DATABASE_DELIVERY_PASSWORD: DEVELOPMENT_DELIVERY_PASSWORD }),
        ...problemsOf({ ...ENABLED, DATABASE_DELIVERY_URL: `postgres://acc_app:${SECRET}@db/acc` }),
      ].join('\n');
      expect(messages).not.toContain(DEVELOPMENT_DELIVERY_PASSWORD);
      expect(messages).not.toContain(SECRET);
    });
  });

  describe('production hardening', () => {
    const PRODUCTION = {
      ...MINIMAL_ENV,
      ...RELEASE_POSTURE,
      APP_ENV: 'production',
      SECRETS_BACKEND: 'vault',
      CORS_ORIGINS: 'https://console.example.com',
      LOG_PRETTY: 'false',
      DATABASE_SSL: 'true',
      OPENAPI_UI_ENABLED: 'false',
      TRUSTED_PROXY_HOPS: '1',
      DATABASE_DISPATCH_PASSWORD: 'a-production-dispatch-credential',
    } as const;

    it('accepts a correctly hardened production environment', () => {
      expect(() => validateEnv({ ...PRODUCTION })).not.toThrow();
    });

    it('refuses to read raw secrets from the environment in production', () => {
      expect(() => validateEnv({ ...PRODUCTION, SECRETS_BACKEND: 'env' })).toThrow(
        /SECRETS_BACKEND=env is not permitted/,
      );
    });

    it('refuses a wildcard CORS origin in production', () => {
      expect(() => validateEnv({ ...PRODUCTION, CORS_ORIGINS: '*' })).toThrow(/must not contain/);
    });

    it('refuses a plaintext CORS origin in production', () => {
      expect(() =>
        validateEnv({ ...PRODUCTION, CORS_ORIGINS: 'http://console.example.com' }),
      ).toThrow(/https:\/\/ only/);
    });

    it('refuses an unencrypted database connection in production', () => {
      expect(() => validateEnv({ ...PRODUCTION, DATABASE_SSL: 'false' })).toThrow(
        /DATABASE_SSL must be true/,
      );
    });

    it('defaults to trusting no proxy hop', () => {
      expect(validateEnv({ ...MINIMAL_ENV }).TRUSTED_PROXY_HOPS).toBe(0);
    });

    it('refuses production without an explicit proxy hop count', () => {
      const { TRUSTED_PROXY_HOPS: _omitted, ...withoutHops } = PRODUCTION;
      void _omitted;
      expect(() => validateEnv({ ...withoutHops })).toThrow(/TRUSTED_PROXY_HOPS must be set/);
      expect(() => validateEnv({ ...PRODUCTION, TRUSTED_PROXY_HOPS: '0' })).not.toThrow();
    });

    it('refuses pretty logging in production', () => {
      expect(() => validateEnv({ ...PRODUCTION, LOG_PRETTY: 'true' })).toThrow(/LOG_PRETTY/);
    });

    it('reports every production problem at once rather than one at a time', () => {
      try {
        validateEnv({
          ...PRODUCTION,
          SECRETS_BACKEND: 'env',
          LOG_PRETTY: 'true',
          DATABASE_SSL: 'false',
        });
        throw new Error('expected validateEnv to throw');
      } catch (error) {
        expect(error).toBeInstanceOf(ConfigurationError);
        expect((error as ConfigurationError).problems).toHaveLength(3);
      }
    });
  });

  describe('SMS_MAX_SEGMENTS (CTO decision D5/E, single-part SMS pilot)', () => {
    const { SMS_MAX_SEGMENTS: _omit, ...POSTURE_WITHOUT_CEILING } = RELEASE_POSTURE;
    const STAGING = {
      ...MINIMAL_ENV,
      ...POSTURE_WITHOUT_CEILING,
      APP_ENV: 'staging',
      DATABASE_DISPATCH_PASSWORD: 'a-staging-dispatch-credential',
    } as const;
    const PRODUCTION = {
      ...MINIMAL_ENV,
      ...POSTURE_WITHOUT_CEILING,
      APP_ENV: 'production',
      SECRETS_BACKEND: 'vault',
      CORS_ORIGINS: 'https://console.example.com',
      LOG_PRETTY: 'false',
      DATABASE_SSL: 'true',
      TRUSTED_PROXY_HOPS: '1',
      DATABASE_DISPATCH_PASSWORD: 'a-production-dispatch-credential',
    } as const;
    const BASES = { staging: STAGING, production: PRODUCTION } as const;
    const problemsOf = (raw: Record<string, unknown>): string[] => {
      try {
        validateEnv(raw);
        return [];
      } catch (error) {
        return [...(error as ConfigurationError).problems];
      }
    };

    it.each(['staging', 'production'] as const)(
      'SP-9: APP_ENV=%s without SMS_MAX_SEGMENTS (unset or blank) is refused',
      (appEnv) => {
        const explicit = `SMS_MAX_SEGMENTS must be set explicitly when APP_ENV=${appEnv}`;
        expect(problemsOf({ ...BASES[appEnv] })).toEqual([
          `${explicit} (1 for the single-part SMS pilot)`,
        ]);
        // A blank value coerces to 0 and fails the schema range before the explicit check.
        expect(problemsOf({ ...BASES[appEnv], SMS_MAX_SEGMENTS: '' }).length).toBeGreaterThan(0);
        expect(problemsOf({ ...BASES[appEnv], SMS_MAX_SEGMENTS: '   ' }).length).toBeGreaterThan(0);
      },
    );

    it.each(['0', '11', '-1', '1.5', '2.0001', 'abc', 'one', '10x'])(
      'SP-9: SMS_MAX_SEGMENTS=%j is refused (integer 1..10 only)',
      (value) => {
        for (const raw of [
          { ...MINIMAL_ENV, SMS_MAX_SEGMENTS: value },
          { ...STAGING, SMS_MAX_SEGMENTS: value },
          { ...PRODUCTION, SMS_MAX_SEGMENTS: value },
        ]) {
          const problems = problemsOf(raw);
          expect(problems.some((p) => p.startsWith('SMS_MAX_SEGMENTS:'))).toBe(true);
        }
      },
    );

    it.each([
      ['1', 1],
      ['10', 10],
      [' 1 ', 1],
    ] as const)('SP-9: SMS_MAX_SEGMENTS=%j is accepted in staging and production', (value, n) => {
      for (const raw of [
        { ...STAGING, SMS_MAX_SEGMENTS: value },
        { ...PRODUCTION, SMS_MAX_SEGMENTS: value },
        { ...MINIMAL_ENV, SMS_MAX_SEGMENTS: value },
      ]) {
        expect(problemsOf(raw)).toEqual([]);
        expect(validateEnv(raw).SMS_MAX_SEGMENTS).toBe(n);
      }
    });

    it.each(['development', 'test'])(
      'SP-9: APP_ENV=%s defaults SMS_MAX_SEGMENTS to 10',
      (appEnv) => {
        const env = validateEnv({
          ...MINIMAL_ENV,
          APP_ENV: appEnv,
          NODE_ENV: appEnv === 'test' ? 'test' : 'development',
        });
        expect(env.SMS_MAX_SEGMENTS).toBe(10);
      },
    );

    it('SP-9: the release example env states the pilot ceiling of 1', () => {
      // deploy/release.env.example is the release operator template (pilot posture).
      const example = readFileSync(
        resolve(__dirname, '../../../../deploy/release.env.example'),
        'utf8',
      );
      expect(example).toMatch(/^SMS_MAX_SEGMENTS=1$/m);
    });
  });
  // R-2 / R-1 / R-9 (CTO authorisation 03-Dec-2026): the generic SMPP adapter.
  describe('SMPP_ADAPTER_ENABLED and REAL_PROVIDER_PERMITTED_RECIPIENTS (R-2, R-1, R-9)', () => {
    const STAGING = {
      ...MINIMAL_ENV,
      ...RELEASE_POSTURE,
      APP_ENV: 'staging',
      DATABASE_DISPATCH_PASSWORD: 'a-staging-dispatch-credential',
    } as const;
    const SMPP_ON = {
      SMPP_ADAPTER_ENABLED: 'true',
      SMPP_PROFILE_FILE: '/etc/acc/smpp.json',
      PROVIDER_CREDENTIAL_KEK_REF: 'env:ACC_PROVIDER_CREDENTIAL_KEK',
      REAL_PROVIDER_PERMITTED_RECIPIENTS: '+919000000001',
    } as const;
    const problemsOf = (raw: Record<string, unknown>): string[] => {
      try {
        validateEnv(raw);
        return [];
      } catch (error) {
        return [...(error as ConfigurationError).problems];
      }
    };

    it('is off by default, with no permitted recipients', () => {
      const env = validateEnv({ ...MINIMAL_ENV });
      expect(env.SMPP_ADAPTER_ENABLED).toBe(false);
      expect(env.REAL_PROVIDER_PERMITTED_RECIPIENTS).toEqual([]);
    });

    it('enabled on staging with its document, key reference and recipients: accepted', () => {
      const env = validateEnv({ ...STAGING, ...SMPP_ON });
      expect(env.SMPP_ADAPTER_ENABLED).toBe(true);
      expect(env.REAL_PROVIDER_PERMITTED_RECIPIENTS).toEqual(['+919000000001']);
    });

    it.each([
      ['SMPP_PROFILE_FILE', 'SMPP_ADAPTER_ENABLED=true requires SMPP_PROFILE_FILE'],
      [
        'PROVIDER_CREDENTIAL_KEK_REF',
        'SMPP_ADAPTER_ENABLED=true requires PROVIDER_CREDENTIAL_KEK_REF',
      ],
      [
        'REAL_PROVIDER_PERMITTED_RECIPIENTS',
        'SMPP_ADAPTER_ENABLED=true requires REAL_PROVIDER_PERMITTED_RECIPIENTS',
      ],
    ])('enabled without %s: refused', (key, problem) => {
      const { [key as keyof typeof SMPP_ON]: _omit, ...rest } = SMPP_ON;
      expect(problemsOf({ ...STAGING, ...rest }).join('\n')).toContain(problem);
    });

    it('a relative document path is refused', () => {
      expect(
        problemsOf({ ...STAGING, ...SMPP_ON, SMPP_PROFILE_FILE: 'smpp.json' }).join('\n'),
      ).toMatch(/SMPP_PROFILE_FILE: must be an absolute path/);
    });

    it('production refuses the adapter and the QA-only recipient list', () => {
      const problems = problemsOf({
        ...MINIMAL_ENV,
        ...RELEASE_POSTURE,
        APP_ENV: 'production',
        SECRETS_BACKEND: 'vault',
        CORS_ORIGINS: 'https://console.example.com',
        LOG_PRETTY: 'false',
        DATABASE_SSL: 'true',
        TRUSTED_PROXY_HOPS: '1',
        DATABASE_DISPATCH_PASSWORD: 'a-production-dispatch-credential',
        ...SMPP_ON,
      }).join('\n');
      expect(problems).toMatch(/SMPP_ADAPTER_ENABLED=true is refused when APP_ENV=production/);
      expect(problems).toMatch(/REAL_PROVIDER_PERMITTED_RECIPIENTS is a QA-only control/);
    });

    it('recipients must be E.164 with +, at most 10, and an error never quotes a number', () => {
      const bad = problemsOf({
        ...STAGING,
        ...SMPP_ON,
        REAL_PROVIDER_PERMITTED_RECIPIENTS: '919000000777',
      });
      expect(bad.join('\n')).toMatch(/E\.164/);
      expect(bad.join('\n')).not.toContain('919000000777');
      const eleven = Array.from(
        { length: 11 },
        (_, i) => `+9190000001${String(i).padStart(2, '0')}`,
      );
      expect(
        problemsOf({
          ...STAGING,
          ...SMPP_ON,
          REAL_PROVIDER_PERMITTED_RECIPIENTS: eleven.join(','),
        }).join('\n'),
      ).toMatch(/at most 10/);
    });

    it('validates PROVIDER_CREDENTIAL_KEK_PREVIOUS_REF and PROVIDER_CREDENTIAL_KEK_FILE safely', () => {
      const env = validateEnv({
        ...STAGING,
        ...SMPP_ON,
        PROVIDER_CREDENTIAL_KEK_PREVIOUS_REF: 'env:ACC_PROVIDER_CREDENTIAL_KEK_PREV',
        PROVIDER_CREDENTIAL_KEK_FILE: '/etc/acc/kek.env',
      });
      expect(env.PROVIDER_CREDENTIAL_KEK_PREVIOUS_REF).toBe('env:ACC_PROVIDER_CREDENTIAL_KEK_PREV');
      expect(env.PROVIDER_CREDENTIAL_KEK_FILE).toBe('/etc/acc/kek.env');

      expect(
        problemsOf({
          ...STAGING,
          PROVIDER_CREDENTIAL_KEK_PREVIOUS_REF: 'env:ACC_PROVIDER_CREDENTIAL_KEK_PREV',
        }).join('\n'),
      ).toMatch(/PROVIDER_CREDENTIAL_KEK_PREVIOUS_REF requires PROVIDER_CREDENTIAL_KEK_REF/);

      expect(
        problemsOf({
          ...STAGING,
          ...SMPP_ON,
          PROVIDER_CREDENTIAL_KEK_PREVIOUS_REF: SMPP_ON.PROVIDER_CREDENTIAL_KEK_REF,
        }).join('\n'),
      ).toMatch(/PROVIDER_CREDENTIAL_KEK_PREVIOUS_REF must differ/);

      expect(
        problemsOf({
          ...STAGING,
          ...SMPP_ON,
          PROVIDER_CREDENTIAL_KEK_FILE: 'relative/kek.env',
        }).join('\n'),
      ).toMatch(/PROVIDER_CREDENTIAL_KEK_FILE: must be an absolute path/);

      expect(
        problemsOf({
          ...MINIMAL_ENV,
          ...RELEASE_POSTURE,
          APP_ENV: 'production',
          SECRETS_BACKEND: 'vault',
          CORS_ORIGINS: 'https://console.example.com',
          LOG_PRETTY: 'false',
          DATABASE_SSL: 'true',
          TRUSTED_PROXY_HOPS: '1',
          DATABASE_DISPATCH_PASSWORD: 'a-production-dispatch-credential',
          PROVIDER_CREDENTIAL_KEK_FILE: '/etc/acc/kek.env',
        }).join('\n'),
      ).toMatch(/PROVIDER_CREDENTIAL_KEK_FILE is a QA-only env-file control/);
    });
  });
});
