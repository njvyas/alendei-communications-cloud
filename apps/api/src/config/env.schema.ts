import { SMS_CONSTRAINTS, SMS_TEMPLATE_CONSTRAINTS } from '@acc/contracts';
import { z } from 'zod';

/**
 * Environment contract. The process refuses to start when any of this fails to
 * validate — there is no "best effort" startup with partial configuration.
 *
 * Production-only requirements are enforced by `productionHardening` at the end
 * of this file rather than by weaker per-field rules, so a development default
 * can never silently survive into production.
 */

const booleanFromEnv = z
  .string()
  .trim()
  .toLowerCase()
  .pipe(z.enum(['true', 'false', '1', '0', 'yes', 'no', 'on', 'off']))
  .transform((value) => ['true', '1', 'yes', 'on'].includes(value));

const port = z.coerce.number().int().min(1).max(65_535);
const positiveInt = z.coerce.number().int().positive();

const postgresUrl = z
  .string()
  .min(1)
  .refine(
    (value) => value.startsWith('postgres://') || value.startsWith('postgresql://'),
    'must be a postgres:// connection string',
  );

/** A `<backend>:<locator>` pointer resolved through SecretsPort (`SECURITY.md` §3). */
const secretRef = z
  .string()
  .regex(/^[a-z0-9_-]+:.+$/i, 'must be a secret reference of the form "<backend>:<locator>"');

const commaSeparated = z.string().transform((value) =>
  value
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0),
);

export const APP_ENVIRONMENTS = ['development', 'test', 'staging', 'production'] as const;
export type AppEnvironment = (typeof APP_ENVIRONMENTS)[number];

export const envSchema = z.object({
  // --- Runtime -------------------------------------------------------------
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  APP_ENV: z.enum(APP_ENVIRONMENTS).default('development'),
  SERVICE_NAME: z.string().min(1).default('acc-api'),
  LOG_LEVEL: z.enum(['trace', 'debug', 'info', 'warn', 'error', 'fatal']).default('info'),
  LOG_PRETTY: booleanFromEnv.default(false),

  // --- HTTP ----------------------------------------------------------------
  API_HOST: z.string().min(1).default('0.0.0.0'),
  API_PORT: port.default(3001),
  API_GLOBAL_PREFIX: z.string().default('api/v1'),
  CORS_ORIGINS: commaSeparated.default([]),
  /**
   * How many reverse-proxy hops to trust for the client IP. Anything above the
   * real hop count lets a client forge `X-Forwarded-For` and bypass the
   * IP-keyed auth rate limits; `0` trusts nothing and uses the socket address.
   *
   * **Defaults to `0` — secure by default** (Gate-B audit, Blocker 5). The
   * previous default of `1` meant a directly-exposed instance let every client
   * choose its own rate-limit bucket. A deployment behind an ingress sets the
   * real hop count explicitly; production requires it to be set at all.
   */
  TRUSTED_PROXY_HOPS: z.coerce.number().int().min(0).max(10).default(0),
  SHUTDOWN_TIMEOUT_SECONDS: positiveInt.max(300).default(15),
  OPENAPI_UI_ENABLED: booleanFromEnv.default(false),

  // --- PostgreSQL ----------------------------------------------------------
  DATABASE_URL: postgresUrl,
  DATABASE_AUTH_URL: postgresUrl,
  DATABASE_ADMIN_URL: postgresUrl.optional(),
  DATABASE_RELAY_URL: postgresUrl.optional(),
  /**
   * The dispatch principal (`acc_dispatch`, ADR-014 §9). Either a full URL, or
   * only its password — the URL is then `DATABASE_URL` with the user replaced.
   * Outside development and test one of them is required and the development
   * password is refused (`dispatchCredentialProblems`).
   */
  DATABASE_DISPATCH_URL: postgresUrl.optional(),
  DATABASE_DISPATCH_PASSWORD: z.string().min(1).optional(),
  /**
   * Phase 5.0: the delivery-receipt principal (`acc_delivery`, migration 0044). Same
   * shape as the dispatch credential, but only consulted — and, outside development
   * and test, only required — when `DELIVERY_WEBHOOKS_ENABLED` is true.
   */
  DATABASE_DELIVERY_URL: postgresUrl.optional(),
  DATABASE_DELIVERY_PASSWORD: z.string().min(1).optional(),
  DATABASE_POOL_MAX: positiveInt.max(500).default(10),
  DATABASE_POOL_IDLE_TIMEOUT_MS: positiveInt.default(30_000),
  DATABASE_STATEMENT_TIMEOUT_MS: positiveInt.default(15_000),
  DATABASE_SSL: booleanFromEnv.default(false),

  // --- Redis ---------------------------------------------------------------
  REDIS_URL: z.string().min(1).startsWith('redis'),
  REDIS_KEY_PREFIX: z.string().min(1).default('acc'),

  // --- Event bus -----------------------------------------------------------
  KAFKA_BROKERS: commaSeparated.refine(
    (brokers) => brokers.length > 0,
    'at least one broker is required',
  ),
  KAFKA_CLIENT_ID: z.string().min(1).default('acc-api'),
  KAFKA_SSL: booleanFromEnv.default(false),
  EVENT_TOPIC_PREFIX: z.string().min(1).default('alendei'),
  OUTBOX_RELAY_ENABLED: booleanFromEnv.default(true),
  OUTBOX_RELAY_POLL_INTERVAL_MS: positiveInt.min(50).default(1_000),
  OUTBOX_RELAY_BATCH_SIZE: positiveInt.max(1_000).default(100),
  OUTBOX_RELAY_MAX_ATTEMPTS: positiveInt.max(100).default(10),

  // --- Message dispatch (ADR-014 §9, D18) -----------------------------------
  /**
   * Runs this instance's dispatch loop, which claims queued messages and
   * submits them. Off, the instance still accepts messages but sends nothing —
   * an API-only replica, or a test that drives the dispatcher itself.
   */
  DISPATCH_WORKER_ENABLED: booleanFromEnv.default(true),
  /**
   * Release 1 (CTO decision G-1, 28-Nov-2026): when true, the routes marked
   * `@ReleaseMessagingGuarded()` (message send, provider create/enable/test-send, assignment
   * create/update/enable, campaign dispatch/schedule/resume, journey activate/resume/enrol) answer
   * 409 `MESSAGING_NOT_AVAILABLE`. Startup refuses it together with the dispatch, campaign or
   * journey loop switched on (`releaseMessagingProblems`). Default false: development and tests
   * are unchanged.
   */
  RELEASE_MESSAGING_DISABLED: booleanFromEnv.default(false),
  DISPATCH_WORKER_POLL_INTERVAL_MS: positiveInt.min(50).max(60_000).default(1_000),
  /**
   * Claims per cycle. Capped at 10: a batch shares one 30 s lease, which is
   * sized for ten claims processed together (`DispatcherService.dispatchBatch`).
   */
  DISPATCH_WORKER_BATCH_SIZE: positiveInt.max(10).default(10),

  // --- Delivery receipts (Phase 5.0) ------------------------------------------
  /**
   * Provider delivery-receipt ingestion. **Off by default.** Off, the API opens no
   * `acc_delivery` connection at all. On, startup refuses unless that principal
   * connects and is RLS-bound (fail closed, AC-GR-3). Must stay off in every
   * environment until reverse-proxy log redaction of the ingress path (OD-19) is
   * in place and verified there, and `db:roles:reconcile` has given the role LOGIN.
   */
  DELIVERY_WEBHOOKS_ENABLED: booleanFromEnv.default(false),
  /**
   * Phase 7 PR 7-4: billing enforcement — funds reservation at message submission
   * (`DECISIONS.md` §1zi.7). **Off by default**, and off, submission is unchanged
   * apart from persisting billable units. On, every submission rates the message,
   * reserves funds atomically with it, and requires an `Idempotency-Key`.
   *
   * Until settlement exists (PR 7-5) nothing releases a reservation, so startup
   * refuses this flag outside tests (`billingEnforcementProblems`, owner decision
   * D-74-4). Enabling it later also requires account provisioning and funding, a
   * readiness report and explicit owner approval.
   */
  BILLING_ENFORCEMENT_ENABLED: booleanFromEnv.default(false),

  // --- Journey runner (Phase 8C PR 8C-3) -------------------------------------
  /**
   * The journey runner (`JourneyRunner`). **Off by default, and refused at startup outside
   * tests** (`journeyRunnerProblems`): no automatic journey processing runs anywhere until its
   * enablement is separately authorised by the owner. Off, no `acc_journey` connection is
   * opened at all.
   */
  JOURNEY_RUNNER_ENABLED: booleanFromEnv.default(false),
  /**
   * The runner principal (`acc_journey`, migration 0064), as a full connection string. There is
   * no derived or development fallback: the role is created NOLOGIN and receives a credential
   * only in the enablement step. Required when `JOURNEY_RUNNER_ENABLED` is true.
   */
  DATABASE_JOURNEY_URL: postgresUrl.optional(),
  JOURNEY_RUNNER_POLL_INTERVAL_MS: positiveInt.min(50).max(60_000).default(1_000),
  /** Claims per cycle (handover §8.2: batch ≤ 10). */
  JOURNEY_RUNNER_BATCH_SIZE: positiveInt.max(10).default(10),
  /** Claims per organisation per cycle (handover §8.2 fairness: ≤ 5). */
  JOURNEY_RUNNER_PER_ORG_LIMIT: positiveInt.max(10).default(5),
  /** Lease of one claim, seconds (handover §8.2: 30 s). */
  JOURNEY_RUNNER_LEASE_SECONDS: positiveInt.min(5).max(600).default(30),
  /**
   * Phase 8C PR 8C-4: event intake (enrolment from `automation_events`) inside the runner loop.
   * **Off by default, refused outside tests**, and only meaningful with JOURNEY_RUNNER_ENABLED.
   * Event *capture* is a separate, database-level switch (`journey_event_capture`, created off).
   */
  JOURNEY_EVENT_INTAKE_ENABLED: booleanFromEnv.default(false),
  /**
   * Phase 8C PR 8C-4: scheduled-trigger firing inside the runner loop. **Off by default, refused
   * outside tests**, and only meaningful with JOURNEY_RUNNER_ENABLED.
   */
  JOURNEY_SCHEDULER_ENABLED: booleanFromEnv.default(false),
  // --- Campaign executor (Phase 8B PR 8B-3b) ---------------------------------
  /**
   * The campaign executor and scheduler (`CampaignDispatchWorker`). **Off by default, and refused
   * at startup outside tests** (`campaignDispatchProblems`). It also requires billing enforcement
   * (owner decision OD-8B3-4), and any enablement outside tests additionally needs recorded
   * Gate 7-A acceptance, a provisioned `acc_campaign` credential and a separate authorisation.
   * Off, no `acc_campaign` connection is opened and `POST …/dispatch` answers
   * `CAMPAIGN_DISPATCH_DISABLED`.
   */
  CAMPAIGN_DISPATCH_ENABLED: booleanFromEnv.default(false),
  /** The executor principal (`acc_campaign`, migration 0068). No derived or development fallback. */
  DATABASE_CAMPAIGN_URL: postgresUrl.optional(),
  CAMPAIGN_DISPATCH_POLL_INTERVAL_MS: positiveInt.min(50).max(60_000).default(1_000),
  /** Campaign claims per cycle. */
  CAMPAIGN_DISPATCH_BATCH_SIZE: positiveInt.max(10).default(5),
  /** Campaign claims per organisation per cycle (fairness). */
  CAMPAIGN_DISPATCH_PER_ORG_LIMIT: positiveInt.max(10).default(2),
  /** Lease of one campaign claim, seconds. */
  CAMPAIGN_DISPATCH_LEASE_SECONDS: positiveInt.min(5).max(600).default(30),
  /**
   * Phase 7 PR 7-6c (`DECISIONS.md` §1zi.9 D-76-3, §1zi.12 O-2): the dual-control
   * threshold for operator resolution of unknown outcomes, in integer paise. Phase 7 PR
   * 7-6d-1 (§1zi.13 D-76d-1): also for credit-limit increases, measured on the increase. **Unset
   * by default, and unset, every charge and every write-off needs a second
   * approver.** Set, a resolution whose customer amount is at or below it executes
   * on request; above it, and for any charge without provider evidence, a second
   * approver is still required. Logged at startup; changed only by a controlled
   * deployment with owner approval (`RELEASE.md`). An empty value means unset.
   */
  BILLING_DUAL_CONTROL_THRESHOLD_PAISE: z.preprocess(
    (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
    z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
  ),
  /**
   * Phase 5.0 PR-C (OD-6): the server pepper for ingress-key hashes, resolved through
   * SecretsPort. A key is stored only as HMAC-SHA256(pepper, key). Required to issue keys
   * and, outside development and test, whenever ingress is enabled.
   */
  WEBHOOK_INGRESS_KEY_PEPPER_REF: secretRef.optional(),
  /**
   * The simulator's NON-PRODUCTION receipt-signing key (spec §E.4), resolved through
   * SecretsPort. Not a provider credential. Without it a simulator receipt cannot be
   * verified and is refused.
   */
  SIMULATOR_WEBHOOK_SIGNING_KEY_REF: secretRef.optional(),
  /** Largest accepted ingress body (OD-11). */
  WEBHOOK_MAX_BODY_BYTES: positiveInt.max(1_048_576).default(65_536),
  /** How long the previous ingress key stays valid after a rotation (OD-6). */
  WEBHOOK_KEY_ROTATION_GRACE_SECONDS: positiveInt.max(604_800).default(86_400),
  /**
   * Ingress rate limits (spec §E.3 steps 1 and 3), fixed windows in Redis. The global and
   * per-source-IP buckets are consumed BEFORE the key is hashed or looked up; the
   * per-provider and per-provider-and-IP buckets after it resolves.
   */
  WEBHOOK_RATE_LIMIT_WINDOW_SECONDS: positiveInt.max(3_600).default(60),
  WEBHOOK_RATE_LIMIT_GLOBAL_MAX: positiveInt.default(6_000),
  WEBHOOK_RATE_LIMIT_IP_MAX: positiveInt.default(600),
  WEBHOOK_RATE_LIMIT_PROVIDER_MAX: positiveInt.default(3_000),
  WEBHOOK_RATE_LIMIT_PROVIDER_IP_MAX: positiveInt.default(600),

  // --- Secrets -------------------------------------------------------------
  SECRETS_BACKEND: z.enum(['env', 'vault', 'aws', 'azure', 'gcp']).default('env'),
  AUTH_JWT_SECRET_REF: secretRef,

  // --- Auth ----------------------------------------------------------------
  AUTH_JWT_ISSUER: z.string().min(1).default('acc'),
  AUTH_JWT_AUDIENCE: z.string().min(1).default('acc-console'),
  AUTH_ACCESS_TOKEN_TTL_SECONDS: positiveInt.max(3_600).default(900),
  AUTH_REFRESH_TOKEN_TTL_SECONDS: positiveInt.default(2_592_000),
  AUTH_WS_TICKET_TTL_SECONDS: positiveInt.max(300).default(30),
  AUTH_MAX_SESSIONS_PER_USER: positiveInt.max(1_000).default(25),

  // --- Bootstrap (ADR-003 D-1) ---------------------------------------------
  // Consumed only by the owner-run `bootstrap` CLI, never by the running API.
  // The password is a *secret reference* resolved through `SecretsPort`, so no
  // plaintext credential ever lives in configuration — and there is deliberately
  // no default, so a missing value fails the bootstrap instead of silently
  // installing a known password.
  AUTH_BOOTSTRAP_EMAIL: z.string().email().optional(),
  AUTH_BOOTSTRAP_PASSWORD_REF: secretRef.optional(),
  AUTH_ARGON2_MEMORY_KIB: positiveInt.min(8_192).default(19_456),
  AUTH_ARGON2_TIME_COST: positiveInt.min(2).max(10).default(2),
  AUTH_ARGON2_PARALLELISM: positiveInt.min(1).max(16).default(1),

  // --- Rate limiting -------------------------------------------------------
  RATE_LIMIT_ENABLED: booleanFromEnv.default(true),
  RATE_LIMIT_DEFAULT_WINDOW_SECONDS: positiveInt.default(60),
  RATE_LIMIT_DEFAULT_MAX: positiveInt.default(600),
  RATE_LIMIT_AUTH_WINDOW_SECONDS: positiveInt.default(60),
  RATE_LIMIT_AUTH_MAX: positiveInt.default(10),
  /** `/auth/refresh` attempts per source IP per auth window. */
  RATE_LIMIT_REFRESH_MAX: positiveInt.default(30),
  /** Failed API-key presentations per source IP per auth window. */
  RATE_LIMIT_API_KEY_FAILURE_MAX: positiveInt.default(20),

  // --- SMS safeguards (Phase 4.1, Gate F.1) -------------------------------
  /**
   * Maximum characters per substituted SMS template variable. An application
   * safeguard, not a regulatory or operator limit (`SMS_TEMPLATE_CONSTRAINTS`).
   */
  SMS_TEMPLATE_VARIABLE_MAX_LENGTH: positiveInt
    .max(SMS_TEMPLATE_CONSTRAINTS.VARIABLE_MAX_LENGTH_CEILING)
    .default(SMS_TEMPLATE_CONSTRAINTS.DEFAULT_VARIABLE_MAX_LENGTH),
  /**
   * Server SMS segment ceiling (CTO decision D5/E, 29-Nov-2026): 1..10. A client
   * `payload.maxSegments` can only lower it. `1` is the single-part pilot posture: a
   * multipart text is refused at submission with 422 `SMS_MULTIPART_NOT_ALLOWED`
   * before anything is written or reserved, and a queued multipart message fails
   * closed at dispatch. Default 10 for development and tests only; staging and
   * production must set it explicitly (checked against the raw value in `validateEnv`).
   */
  SMS_MAX_SEGMENTS: positiveInt
    .max(SMS_CONSTRAINTS.DEFAULT_MAX_SEGMENTS)
    .default(SMS_CONSTRAINTS.DEFAULT_MAX_SEGMENTS),

  // --- Generic SMPP adapter (R-2, R-1, R-9; CTO authorisation 03-Dec-2026) ----
  /**
   * The vendor-neutral SMPP adapter. **Off by default.** Off, it has no profiles, opens no
   * connection, and every SMPP submission is refused locally. On (non-production only), the
   * profiles are read from `SMPP_PROFILE_FILE` and validated strictly at start-up (fail closed),
   * and sessions start only on an instance that runs the dispatch worker.
   */
  SMPP_ADAPTER_ENABLED: booleanFromEnv.default(false),
  /** Absolute path of the SMPP runtime configuration document (`runtime-config.ts`). */
  SMPP_PROFILE_FILE: z
    .string()
    .trim()
    .refine((v) => v.startsWith('/'), 'must be an absolute path')
    .optional(),
  /**
   * R-1: the secrets reference of the provider credential key-encryption key. Provider
   * credentials are stored only as sealed envelopes (`docs/PROVIDER_CREDENTIAL_SEALING.md`).
   */
  PROVIDER_CREDENTIAL_KEK_REF: secretRef.optional(),
  /**
   * R-1 rotation: optional previous KEK reference accepted alongside `PROVIDER_CREDENTIAL_KEK_REF`
   * during zero-downtime key rotation (`accpc2.<kid>.*`).
   */
  PROVIDER_CREDENTIAL_KEK_PREVIOUS_REF: secretRef.optional(),
  /**
   * R-1 trust-plane separation (QA pilot): optional absolute path to a dedicated root/mode-600
   * key file holding KEK values outside `release.env` and `process.env`.
   */
  PROVIDER_CREDENTIAL_KEK_FILE: z
    .string()
    .trim()
    .refine((v) => v.startsWith('/'), 'must be an absolute path')
    .optional(),
  /**
   * R-9: the only recipients a real (non-simulator) provider may be asked to send to, as
   * E.164 numbers, comma-separated, at most 10. Enforced by the submission executor for every
   * non-simulator adapter: empty means no real send is permitted. Refused in production.
   * Personal data: never logged; errors never quote an entry.
   */
  REAL_PROVIDER_PERMITTED_RECIPIENTS: commaSeparated
    .refine(
      (list) => list.every((n) => /^\+[1-9][0-9]{5,14}$/.test(n)),
      'every entry must be an E.164 number with a leading +',
    )
    .refine((list) => list.length <= 10, 'at most 10 numbers')
    .default([]),

  // --- Observability -------------------------------------------------------
  OTEL_ENABLED: booleanFromEnv.default(false),
  OTEL_EXPORTER_OTLP_ENDPOINT: z.string().url().default('http://localhost:4318'),
  OTEL_TRACES_SAMPLER_RATIO: z.coerce.number().min(0).max(1).default(1),
  METRICS_ENABLED: booleanFromEnv.default(true),
  METRICS_PATH: z.string().startsWith('/').default('/metrics'),
});

export type Env = z.infer<typeof envSchema>;

/**
 * Requirements that only apply outside development/test. Kept in one place so
 * the full production contract is reviewable at a glance.
 */
/** The dispatch principal every dispatch credential must log in as. */
export const DISPATCH_ROLE = 'acc_dispatch';

/**
 * The well-known local password of `acc_dispatch` (docker-compose development
 * stack). Used only when `APP_ENV` is `development` or `test` and no dispatch
 * credential is configured; refused everywhere else.
 */
export const DEVELOPMENT_DISPATCH_PASSWORD = 'acc_dispatch_dev_password';

const DEVELOPMENT_ENVIRONMENTS: readonly AppEnvironment[] = ['development', 'test'];

/** Whether the development-only dispatch password may stand in for a configured one. */
export function allowsDevelopmentDispatchPassword(appEnv: AppEnvironment): boolean {
  return DEVELOPMENT_ENVIRONMENTS.includes(appEnv);
}

/** The delivery-receipt principal every delivery credential must log in as (Phase 5.0). */
export const DELIVERY_ROLE = 'acc_delivery';
/** Phase 8C PR 8C-3: the journey runner principal (migration 0064). */
export const JOURNEY_ROLE = 'acc_journey';
/** Phase 8B PR 8B-3b: the campaign executor principal (migration 0068). */
export const CAMPAIGN_ROLE = 'acc_campaign';

/** The well-known local password of `acc_delivery`; development and test only. */
export const DEVELOPMENT_DELIVERY_PASSWORD = 'acc_delivery_dev_password';

interface PrincipalLoginSpec {
  readonly role: string;
  readonly urlVariable: 'DATABASE_DISPATCH_URL' | 'DATABASE_DELIVERY_URL';
  readonly passwordVariable: 'DATABASE_DISPATCH_PASSWORD' | 'DATABASE_DELIVERY_PASSWORD';
  readonly developmentPassword: string;
  /** Appended to the "must be set" message to say when the credential is required. */
  readonly requiredWhen?: string;
}

/**
 * Staging and production must name their own credential for a dedicated principal
 * (B3, first release): before this rule a missing one silently became the published
 * development password. Messages name the variable, never its value.
 */
function principalCredentialProblems(env: Env, spec: PrincipalLoginSpec): string[] {
  if (allowsDevelopmentDispatchPassword(env.APP_ENV)) return [];
  const where = `when APP_ENV=${env.APP_ENV}${spec.requiredWhen ?? ''}`;

  const configuredUrl = env[spec.urlVariable];
  if (configuredUrl) {
    const url = new URL(configuredUrl);
    const problems: string[] = [];
    if (decodeURIComponent(url.username) !== spec.role) {
      problems.push(`${spec.urlVariable} must log in as ${spec.role} ${where}`);
    }
    const password = decodeURIComponent(url.password);
    if (password === '') {
      problems.push(`${spec.urlVariable} must carry a password ${where}`);
    } else if (password === spec.developmentPassword) {
      problems.push(`${spec.urlVariable} must not use the development password ${where}`);
    }
    return problems;
  }
  const configuredPassword = env[spec.passwordVariable];
  if (configuredPassword) {
    return configuredPassword === spec.developmentPassword
      ? [`${spec.passwordVariable} must not be the development password ${where}`]
      : [];
  }
  return [
    `${spec.urlVariable} or ${spec.passwordVariable} must be set ${where}: ` +
      'the development password stands in only for development and test',
  ];
}

function dispatchCredentialProblems(env: Env): string[] {
  return principalCredentialProblems(env, {
    role: DISPATCH_ROLE,
    urlVariable: 'DATABASE_DISPATCH_URL',
    passwordVariable: 'DATABASE_DISPATCH_PASSWORD',
    developmentPassword: DEVELOPMENT_DISPATCH_PASSWORD,
  });
}

/**
 * Phase 5.0: the `acc_delivery` credential follows the dispatch rules, but only while
 * delivery-receipt ingestion is enabled — with the flag off no delivery pool exists.
 */
function deliveryCredentialProblems(env: Env): string[] {
  if (!env.DELIVERY_WEBHOOKS_ENABLED) return [];
  const pepper =
    allowsDevelopmentDispatchPassword(env.APP_ENV) || env.WEBHOOK_INGRESS_KEY_PEPPER_REF
      ? []
      : [
          `WEBHOOK_INGRESS_KEY_PEPPER_REF must be set when APP_ENV=${env.APP_ENV} and DELIVERY_WEBHOOKS_ENABLED=true`,
        ];
  return [
    ...pepper,
    ...principalCredentialProblems(env, {
      role: DELIVERY_ROLE,
      urlVariable: 'DATABASE_DELIVERY_URL',
      passwordVariable: 'DATABASE_DELIVERY_PASSWORD',
      developmentPassword: DEVELOPMENT_DELIVERY_PASSWORD,
      requiredWhen: ' and DELIVERY_WEBHOOKS_ENABLED=true',
    }),
  ];
}

/**
 * Owner decision D-74-4 (09-Nov-2026): billing enforcement is refused at startup
 * outside tests until PR 7-5 (settlement) is complete — in PR 7-4 a reservation is
 * never released, so enabling it against real traffic would hold funds
 * indefinitely. PR 7-5 replaces this guard.
 */
function billingEnforcementProblems(env: Env): string[] {
  if (!env.BILLING_ENFORCEMENT_ENABLED) return [];
  if (env.NODE_ENV === 'test' && env.APP_ENV === 'test') return [];
  return [
    `BILLING_ENFORCEMENT_ENABLED=true is refused (NODE_ENV=${env.NODE_ENV}, APP_ENV=${env.APP_ENV}): ` +
      'until settlement (Phase 7 PR 7-5) is complete, billing enforcement is permitted only in tests ' +
      '(NODE_ENV=test and APP_ENV=test). Enabling it requires account provisioning and funding, ' +
      'a readiness report and explicit owner approval.',
  ];
}

/**
 * Phase 8C PR 8C-3: the journey runner must not process anything until its enablement is
 * separately authorised (owner instruction, 14-Nov-2026). Enabling it is refused outside tests
 * (NODE_ENV=test and APP_ENV=test), and even there it needs an explicit `DATABASE_JOURNEY_URL`.
 */
function journeyRunnerProblems(env: Env): string[] {
  if (!env.JOURNEY_RUNNER_ENABLED) return [];
  const problems: string[] = [];
  if (!(env.NODE_ENV === 'test' && env.APP_ENV === 'test')) {
    problems.push(
      `JOURNEY_RUNNER_ENABLED=true is refused (NODE_ENV=${env.NODE_ENV}, APP_ENV=${env.APP_ENV}): ` +
        'automatic journey processing is not authorised. Enabling the runner requires an explicit ' +
        'owner decision, a provisioned acc_journey credential and a reviewed enablement change.',
    );
  }
  if (!env.DATABASE_JOURNEY_URL) {
    problems.push('DATABASE_JOURNEY_URL must be set when JOURNEY_RUNNER_ENABLED=true');
  }
  return problems;
}

/**
 * Phase 8B PR 8B-3b: campaign dispatch must not run until its enablement is separately authorised
 * (OD-8B3-4, PHASE-8B-3-HANDOVER-Rev2 §7). Refused outside tests (NODE_ENV=test and APP_ENV=test);
 * in EVERY environment it requires billing enforcement and an explicit `DATABASE_CAMPAIGN_URL`.
 */
export function campaignDispatchProblems(env: Env): string[] {
  if (!env.CAMPAIGN_DISPATCH_ENABLED) return [];
  const problems: string[] = [];
  if (!(env.NODE_ENV === 'test' && env.APP_ENV === 'test')) {
    problems.push(
      `CAMPAIGN_DISPATCH_ENABLED=true is refused (NODE_ENV=${env.NODE_ENV}, APP_ENV=${env.APP_ENV}): ` +
        'campaign sending is not authorised. Enabling it requires recorded Gate 7-A acceptance, ' +
        'billing enforcement, a provisioned acc_campaign credential and a separate owner authorisation.',
    );
  }
  if (!env.BILLING_ENFORCEMENT_ENABLED) {
    problems.push(
      'CAMPAIGN_DISPATCH_ENABLED=true requires BILLING_ENFORCEMENT_ENABLED=true (OD-8B3-4): campaign messages are always reserved',
    );
  }
  if (!env.DATABASE_CAMPAIGN_URL) {
    problems.push('DATABASE_CAMPAIGN_URL must be set when CAMPAIGN_DISPATCH_ENABLED=true');
  }
  return problems;
}

/**
 * Phase 8C PR 8C-4: event intake and scheduled-trigger firing run inside the runner loop. Each
 * is refused outside tests, and each requires the runner to be enabled (which is itself refused
 * outside tests).
 */
function journeyTriggerProcessingProblems(env: Env): string[] {
  const problems: string[] = [];
  for (const flag of ['JOURNEY_EVENT_INTAKE_ENABLED', 'JOURNEY_SCHEDULER_ENABLED'] as const) {
    if (!env[flag]) continue;
    if (!(env.NODE_ENV === 'test' && env.APP_ENV === 'test')) {
      problems.push(
        `${flag}=true is refused (NODE_ENV=${env.NODE_ENV}, APP_ENV=${env.APP_ENV}): automatic journey ` +
          'processing is not authorised. Enabling it requires an explicit owner decision.',
      );
    }
    if (!env.JOURNEY_RUNNER_ENABLED) {
      problems.push(`${flag}=true requires JOURNEY_RUNNER_ENABLED=true`);
    }
  }
  return problems;
}

/**
 * R-2 / R-1 / R-9 (CTO authorisation 03-Dec-2026): the generic SMPP adapter is a
 * non-production pilot capability. Enabled, it needs its profile document, the provider
 * credential key-encryption key and at least one permitted recipient; production refuses it
 * (and the permitted-recipient list) until a separate go/no-go.
 */
export function smppAdapterProblems(env: Env): string[] {
  const problems: string[] = [];
  if (env.APP_ENV === 'production') {
    if (env.SMPP_ADAPTER_ENABLED) {
      problems.push(
        'SMPP_ADAPTER_ENABLED=true is refused when APP_ENV=production: the SMPP adapter is a ' +
          'QA pilot capability and production use needs a separate go/no-go',
      );
    }
    if (env.REAL_PROVIDER_PERMITTED_RECIPIENTS.length > 0) {
      problems.push(
        'REAL_PROVIDER_PERMITTED_RECIPIENTS is a QA-only control and is refused when APP_ENV=production',
      );
    }
    if (env.PROVIDER_CREDENTIAL_KEK_FILE) {
      problems.push(
        'PROVIDER_CREDENTIAL_KEK_FILE is a QA-only env-file control and is refused when APP_ENV=production',
      );
    }
    return problems;
  }
  if (env.PROVIDER_CREDENTIAL_KEK_PREVIOUS_REF && !env.PROVIDER_CREDENTIAL_KEK_REF) {
    problems.push(
      'PROVIDER_CREDENTIAL_KEK_PREVIOUS_REF requires PROVIDER_CREDENTIAL_KEK_REF to be set',
    );
  }
  if (
    env.PROVIDER_CREDENTIAL_KEK_PREVIOUS_REF &&
    env.PROVIDER_CREDENTIAL_KEK_REF &&
    env.PROVIDER_CREDENTIAL_KEK_PREVIOUS_REF === env.PROVIDER_CREDENTIAL_KEK_REF
  ) {
    problems.push(
      'PROVIDER_CREDENTIAL_KEK_PREVIOUS_REF must differ from PROVIDER_CREDENTIAL_KEK_REF',
    );
  }
  if (!env.SMPP_ADAPTER_ENABLED) return problems;
  if (!env.SMPP_PROFILE_FILE) {
    problems.push('SMPP_ADAPTER_ENABLED=true requires SMPP_PROFILE_FILE');
  }
  if (!env.PROVIDER_CREDENTIAL_KEK_REF) {
    problems.push(
      'SMPP_ADAPTER_ENABLED=true requires PROVIDER_CREDENTIAL_KEK_REF (sealed provider credentials)',
    );
  }
  if (env.REAL_PROVIDER_PERMITTED_RECIPIENTS.length === 0) {
    problems.push(
      'SMPP_ADAPTER_ENABLED=true requires REAL_PROVIDER_PERMITTED_RECIPIENTS: a real provider ' +
        'may send only to explicitly permitted numbers',
    );
  }
  return problems;
}

/**
 * Release 1 (CTO decision G-1): `RELEASE_MESSAGING_DISABLED=true` contradicts any loop that
 * sends or executes outbound work, so the start is refused rather than one of them winning.
 */
export function releaseMessagingProblems(env: Env): string[] {
  if (!env.RELEASE_MESSAGING_DISABLED) return [];
  const contradicting = (
    [
      ['DISPATCH_WORKER_ENABLED', env.DISPATCH_WORKER_ENABLED],
      ['CAMPAIGN_DISPATCH_ENABLED', env.CAMPAIGN_DISPATCH_ENABLED],
      ['JOURNEY_RUNNER_ENABLED', env.JOURNEY_RUNNER_ENABLED],
    ] as const
  )
    .filter(([, on]) => on)
    .map(([name]) => name);
  return contradicting.map(
    (name) =>
      `${name}=true contradicts RELEASE_MESSAGING_DISABLED=true: message sending and outbound execution are disabled in this release, so nothing that sends or executes may run`,
  );
}

function productionHardening(env: Env): string[] {
  if (env.APP_ENV !== 'production') return [];
  const problems: string[] = [];

  if (env.SECRETS_BACKEND === 'env') {
    problems.push(
      'SECRETS_BACKEND=env is not permitted when APP_ENV=production: application code must ' +
        'not read raw secret material from the environment (SECURITY.md §3). No non-env ' +
        'backend is implemented yet, so production is intentionally not yet runnable.',
    );
  }
  if (env.CORS_ORIGINS.includes('*')) {
    problems.push('CORS_ORIGINS must not contain "*" when APP_ENV=production');
  }
  if (env.CORS_ORIGINS.some((origin) => origin.startsWith('http://'))) {
    problems.push('CORS_ORIGINS must be https:// only when APP_ENV=production');
  }
  if (env.LOG_PRETTY) {
    problems.push('LOG_PRETTY must be false when APP_ENV=production (structured JSON only)');
  }
  if (!env.DATABASE_SSL) {
    problems.push('DATABASE_SSL must be true when APP_ENV=production (SECURITY.md §2)');
  }
  // OPENAPI_UI_ENABLED is permitted in production (Phase 1C.3 ADR, G3): outside
  // development the document requires a signed-in user session and no UI is
  // served, so enabling it no longer publishes anything.
  return problems;
}

export class ConfigurationError extends Error {
  constructor(readonly problems: readonly string[]) {
    super(`Invalid configuration:\n  - ${problems.join('\n  - ')}`);
    this.name = 'ConfigurationError';
  }
}

/** Parses and hardens the environment, throwing `ConfigurationError` on any problem. */
export function validateEnv(raw: Record<string, unknown>): Env {
  const parsed = envSchema.safeParse(raw);
  if (!parsed.success) {
    const problems = parsed.error.issues.map(
      (issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`,
    );
    throw new ConfigurationError(problems);
  }

  const problems = [
    ...productionHardening(parsed.data),
    ...dispatchCredentialProblems(parsed.data),
    ...deliveryCredentialProblems(parsed.data),
    ...billingEnforcementProblems(parsed.data),
    ...journeyRunnerProblems(parsed.data),
    ...journeyTriggerProcessingProblems(parsed.data),
    ...campaignDispatchProblems(parsed.data),
    ...releaseMessagingProblems(parsed.data),
    ...smppAdapterProblems(parsed.data),
  ];
  // Checked against the raw input, because after parsing a default is
  // indistinguishable from a choice: production must *state* how many proxy
  // hops sit in front of it rather than inherit one (Gate-B audit, Blocker 5).
  // Release 1 (G-1, Gemini F-04): a release host must state its messaging posture rather than
  // inherit the development default (false); production must keep it on for Release 1.
  if (
    (parsed.data.APP_ENV === 'staging' || parsed.data.APP_ENV === 'production') &&
    (raw.RELEASE_MESSAGING_DISABLED === undefined ||
      String(raw.RELEASE_MESSAGING_DISABLED).trim() === '')
  ) {
    problems.push(
      `RELEASE_MESSAGING_DISABLED must be set explicitly when APP_ENV=${parsed.data.APP_ENV} ` +
        '(true for Release 1: no outbound sending)',
    );
  } else if (parsed.data.APP_ENV === 'production' && !parsed.data.RELEASE_MESSAGING_DISABLED) {
    problems.push(
      'RELEASE_MESSAGING_DISABLED=false is refused when APP_ENV=production: Release 1 ships ' +
        'without outbound sending, and enabling it needs a reviewed change and a separate go/no-go',
    );
  }
  // D5/E: a release host must state its SMS segment ceiling rather than inherit 10.
  if (
    (parsed.data.APP_ENV === 'staging' || parsed.data.APP_ENV === 'production') &&
    (raw.SMS_MAX_SEGMENTS === undefined || String(raw.SMS_MAX_SEGMENTS).trim() === '')
  ) {
    problems.push(
      `SMS_MAX_SEGMENTS must be set explicitly when APP_ENV=${parsed.data.APP_ENV} ` +
        '(1 for the single-part SMS pilot)',
    );
  }
  if (
    parsed.data.APP_ENV === 'production' &&
    (raw.TRUSTED_PROXY_HOPS === undefined || String(raw.TRUSTED_PROXY_HOPS).trim() === '')
  ) {
    problems.push(
      'TRUSTED_PROXY_HOPS must be set explicitly when APP_ENV=production (0 when directly ' +
        'exposed, otherwise the exact number of reverse proxies in front of the API)',
    );
  }
  if (problems.length > 0) {
    throw new ConfigurationError(problems);
  }

  return parsed.data;
}
