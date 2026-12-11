import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  text,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

import { bytea, createdAt, primaryId, timestamps, tstz } from './_shared';
import { users } from './iam';

/**
 * Channel and provider catalogue (Phase 2.1, `DATABASE.md` §3, ADR-013).
 *
 * **Global, not tenant-scoped.** No table here carries `org_id`, `reseller_id`
 * or `workspace_id`: a provider is platform infrastructure, not tenant data.
 * Their RLS policies (migration `0018`) therefore do not filter by tenant
 * context; they admit only a transaction carrying a validated platform-scope
 * claim (`app_has_platform_scope()`), and name no role (ADR-013 F-3).
 *
 * SMPP P1 (migration `0071`): `providers.deleted_at` (soft deletion) and the non-secret
 * `provider_smpp_profiles`. The sealed bind-credential table of the same migration is
 * deliberately NOT modelled here: it is read and written only by the secrets module
 * (`apps/api/src/secrets/`), with parameterised SQL, so no provider or catalogue code can select
 * it through this schema (ADR-017 amendment §2.2; credential-absence guard).
 *
 * Phase 2.3 (migration `0022`) adds the health and circuit-breaker state to
 * `providers` and the append-only `provider_health` samples
 * (`PROVIDER_ADAPTER.md` §5-§6).
 */

export const channelCode = pgEnum('channel_code', ['whatsapp', 'rcs', 'sms', 'email', 'voice']);
export const channelStatus = pgEnum('channel_status', ['active', 'disabled']);
/** Administrative status — the only place `draining` exists (ADR-013 F-5). */
export const providerStatus = pgEnum('provider_status', ['active', 'disabled', 'draining']);
export const providerHealthState = pgEnum('provider_health_state', [
  'healthy',
  'degraded',
  'critical',
  'offline',
]);
export const providerCircuitState = pgEnum('provider_circuit_state', [
  'closed',
  'open',
  'half_open',
]);
export const providerHealthSampleKind = pgEnum('provider_health_sample_kind', [
  'submission',
  'probe',
  'override',
]);
export const providerHealthClassification = pgEnum('provider_health_classification', [
  'success',
  'failure',
  'neutral',
]);
export const providerHealthSource = pgEnum('provider_health_source', ['automatic', 'manual']);

/** Seeded by migration `0018`; read-only through the API (ADR-013 F-2). */
export const channels = pgTable(
  'channels',
  {
    id: primaryId(),
    code: channelCode('code').notNull(),
    displayName: text('display_name').notNull(),
    status: channelStatus('status').notNull().default('active'),
    ...timestamps(),
  },
  (table) => [uniqueIndex('channels_code_key').on(table.code)],
);

export const providers = pgTable(
  'providers',
  {
    id: primaryId(),
    channelId: uuid('channel_id')
      .notNull()
      .references(() => channels.id, { onDelete: 'restrict' }),
    name: text('name').notNull(),
    /** Names an adapter registered in code (`PROVIDER_ADAPTER_KEYS`; ADR-013 F-9). */
    adapterKey: text('adapter_key').notNull(),
    /** A new provider carries no traffic until an administrator enables it. */
    status: providerStatus('status').notNull().default('disabled'),
    /** Observed health: the override when set, otherwise derived from samples (`PROVIDER_ADAPTER.md` §5c). */
    healthState: providerHealthState('health_state').notNull().default('healthy'),
    /** A manual pin of `health_state` (§5d); written only by a `providers.manage` holder. */
    healthOverride: providerHealthState('health_override'),
    /** When `health_state` last changed (injected clock). */
    healthChangedAt: tstz('health_changed_at'),
    /** Moved only along the four circuit edges (§6b). */
    circuitState: providerCircuitState('circuit_state').notNull().default('closed'),
    /** +1 on every circuit transition; a ticket from an older generation is stale (§6d). */
    circuitGeneration: bigint('circuit_generation', { mode: 'number' }).notNull().default(0),
    /** When `circuit_state` last changed (injected clock); the cooldown runs from here. */
    circuitChangedAt: tstz('circuit_changed_at'),
    /**
     * The live `half_open` probe slots, `[{ id, leaseUntil }]` — at most the
     * policy's `halfOpenMaxProbes` admitted (§6c; migration `0023`).
     */
    circuitProbes: jsonb('circuit_probes')
      .$type<{ id: string; leaseUntil: string }[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    /** Successful probes in the current `half_open` episode. */
    circuitProbeSuccesses: integer('circuit_probe_successes').notNull().default(0),
    /**
     * Phase 5.0 (0044): webhook ingress. Only the SHA-256 (peppered) hash of the ingress key
     * is stored; the plaintext is shown once at creation/rotation. The previous hash stays
     * valid until its expiry (rotation grace). Never serialised into an API response.
     */
    webhookIngressKeyHash: bytea('webhook_ingress_key_hash'),
    webhookIngressKeyPreviousHash: bytea('webhook_ingress_key_previous_hash'),
    webhookIngressKeyPreviousExpiresAt: tstz('webhook_ingress_key_previous_expires_at'),
    webhookIngressKeyRotatedAt: tstz('webhook_ingress_key_rotated_at'),
    /** Per-provider ingress kill switch (OD-12); off by default. */
    webhookIngressEnabled: boolean('webhook_ingress_enabled').notNull().default(false),
    /**
     * SMPP P1 (0071): soft deletion. Set once (a trigger refuses any change afterwards) and only
     * on a disabled provider (`providers_deleted_is_disabled`); a deleted provider keeps its
     * history and frees its name.
     */
    deletedAt: tstz('deleted_at'),
    ...timestamps(),
  },
  (table) => [
    // One live provider of a given name per channel, case-insensitively. This is
    // what makes `POST /providers` naturally idempotent: a retried create is a
    // `409`, never a second provider (`API.md` §4a). A soft-deleted provider (0071)
    // no longer holds its name.
    uniqueIndex('providers_channel_name_key')
      .on(table.channelId, sql`lower(${table.name})`)
      .where(sql`${table.deletedAt} IS NULL`),
    check(
      'providers_deleted_is_disabled',
      sql`${table.deletedAt} IS NULL OR ${table.status} = 'disabled'`,
    ),
    unique('providers_id_channel_id_key').on(table.id, table.channelId),
    index('providers_status_idx').on(table.status),
    check(
      'providers_name_length',
      sql`char_length(${table.name}) BETWEEN 1 AND 200 AND ${table.name} = btrim(${table.name})`,
    ),
    check('providers_adapter_key_format', sql`${table.adapterKey} ~ '^[a-z][a-z0-9_]{0,63}$'`),
    // Phase 2.3: the stored state is internally consistent whoever writes it.
    check(
      'providers_health_override_applied',
      sql`${table.healthOverride} IS NULL OR ${table.healthState} = ${table.healthOverride}`,
    ),
    check('providers_circuit_generation_nonnegative', sql`${table.circuitGeneration} >= 0`),
    check(
      'providers_circuit_changed_at_present',
      sql`${table.circuitState} = 'closed' OR ${table.circuitChangedAt} IS NOT NULL`,
    ),
    check(
      'providers_circuit_probes',
      sql`jsonb_typeof(${table.circuitProbes}) = 'array' AND jsonb_array_length(${table.circuitProbes}) <= 10 AND (jsonb_array_length(${table.circuitProbes}) = 0 OR ${table.circuitState} = 'half_open')`,
    ),
    check(
      'providers_circuit_probe_successes',
      sql`${table.circuitProbeSuccesses} >= 0 AND (${table.circuitProbeSuccesses} = 0 OR ${table.circuitState} = 'half_open')`,
    ),
  ],
);

/** Declared, non-secret capabilities; replaced as a whole set (`PUT /providers/:id/capabilities`). */
export const providerCapabilities = pgTable(
  'provider_capabilities',
  {
    id: primaryId(),
    providerId: uuid('provider_id')
      .notNull()
      .references(() => providers.id, { onDelete: 'restrict' }),
    capabilityKey: text('capability_key').notNull(),
    value: jsonb('value').notNull(),
    ...timestamps(),
  },
  (table) => [
    uniqueIndex('provider_capabilities_provider_key_key').on(table.providerId, table.capabilityKey),
    check(
      'provider_capabilities_key_format',
      sql`${table.capabilityKey} ~ '^[a-z][a-z0-9_]{1,63}$'`,
    ),
    check('provider_capabilities_value_size', sql`octet_length(${table.value}::text) <= 4096`),
  ],
);

/**
 * One row per health observation (Phase 2.3, `PROVIDER_ADAPTER.md` §5a).
 * Append-only: no `UPDATE`/`DELETE` grant, and a trigger refuses both (and
 * `TRUNCATE`) for every principal, migration `0022`.
 *
 * `classification` is fixed by `outcome` (§5b), and the database checks it, so
 * a sample can never be recorded as something other than what it was.
 */
export const providerHealth = pgTable(
  'provider_health',
  {
    id: primaryId(),
    providerId: uuid('provider_id')
      .notNull()
      .references(() => providers.id, { onDelete: 'restrict' }),
    kind: providerHealthSampleKind('kind').notNull(),
    attemptId: uuid('attempt_id'),
    outcome: text('outcome').notNull(),
    classification: providerHealthClassification('classification').notNull(),
    latencyMs: integer('latency_ms'),
    /** The provider's health and circuit state after this sample was applied. */
    healthState: providerHealthState('health_state').notNull(),
    circuitState: providerCircuitState('circuit_state').notNull(),
    /** The circuit episode the observation belongs to (§6d). */
    circuitGeneration: bigint('circuit_generation', { mode: 'number' }).notNull(),
    /** The circuit policy version the decision used (§6a; migration `0023`). */
    circuitPolicyVersion: bigint('circuit_policy_version', { mode: 'number' }).notNull().default(1),
    source: providerHealthSource('source').notNull(),
    /** The injected clock: what every window is measured on. */
    observedAt: tstz('observed_at').notNull(),
    /** Database time, for forensics. */
    createdAt: createdAt(),
  },
  (table) => [
    index('provider_health_window_idx').on(table.providerId, table.observedAt, table.id),
    index('provider_health_provider_id_idx').on(table.providerId, table.id),
    check(
      'provider_health_outcome_by_kind',
      sql`(${table.kind} = 'submission' AND ${table.outcome} IN ('accepted','timeout','provider_error','rate_limited','auth_error','invalid_request','invalid_recipient','unsupported_content','configuration_error','unknown'))
       OR (${table.kind} = 'probe' AND ${table.outcome} IN ('healthy','unhealthy','timeout'))
       OR (${table.kind} = 'override' AND ${table.outcome} = 'manual')`,
    ),
    check(
      'provider_health_classification_by_outcome',
      sql`${table.classification} = CASE
        WHEN ${table.kind} = 'override' THEN 'neutral'
        WHEN ${table.kind} = 'probe' AND ${table.outcome} = 'healthy' THEN 'success'
        WHEN ${table.kind} = 'probe' THEN 'failure'
        WHEN ${table.outcome} = 'accepted' THEN 'success'
        WHEN ${table.outcome} IN ('timeout','provider_error','rate_limited','unknown') THEN 'failure'
        ELSE 'neutral' END::provider_health_classification`,
    ),
    check(
      'provider_health_source_by_kind',
      sql`(${table.source} = 'manual') = (${table.kind} = 'override')`,
    ),
    check(
      'provider_health_latency',
      sql`(${table.latencyMs} IS NULL) = (${table.kind} = 'override') AND (${table.latencyMs} IS NULL OR ${table.latencyMs} >= 0)`,
    ),
    check('provider_health_generation_nonnegative', sql`${table.circuitGeneration} >= 0`),
  ],
);

/**
 * The platform circuit policy (`PROVIDER_ADAPTER.md` §6a; migration `0023`,
 * Gate D.3 remediation). Exactly one row, seeded by the migration; changed only
 * by `PUT /provider-circuit-policy` (`providers.manage`). Every bound is a
 * `CHECK`, and a trigger advances `version` by exactly one per update.
 */
export const providerCircuitPolicy = pgTable(
  'provider_circuit_policy',
  {
    scope: text('scope').primaryKey().default('platform'),
    windowMs: integer('window_ms').notNull(),
    windowMaxSamples: integer('window_max_samples').notNull(),
    minSamples: integer('min_samples').notNull(),
    failurePercent: integer('failure_percent').notNull(),
    cooldownMs: integer('cooldown_ms').notNull(),
    halfOpenMaxProbes: integer('half_open_max_probes').notNull(),
    probeLeaseMs: integer('probe_lease_ms').notNull(),
    halfOpenSuccessesToClose: integer('half_open_successes_to_close').notNull(),
    version: bigint('version', { mode: 'number' }).notNull().default(1),
    ...timestamps(),
  },
  (table) => [
    check('provider_circuit_policy_singleton', sql`${table.scope} = 'platform'`),
    check('provider_circuit_policy_window_ms', sql`${table.windowMs} BETWEEN 10000 AND 3600000`),
    check(
      'provider_circuit_policy_window_max_samples',
      sql`${table.windowMaxSamples} BETWEEN 1 AND 200`,
    ),
    check('provider_circuit_policy_min_samples', sql`${table.minSamples} BETWEEN 1 AND 200`),
    check(
      'provider_circuit_policy_min_le_max',
      sql`${table.minSamples} <= ${table.windowMaxSamples}`,
    ),
    check(
      'provider_circuit_policy_failure_percent',
      sql`${table.failurePercent} BETWEEN 1 AND 100`,
    ),
    check('provider_circuit_policy_cooldown_ms', sql`${table.cooldownMs} BETWEEN 1000 AND 3600000`),
    check(
      'provider_circuit_policy_half_open_max_probes',
      sql`${table.halfOpenMaxProbes} BETWEEN 1 AND 10`,
    ),
    check(
      'provider_circuit_policy_probe_lease_ms',
      sql`${table.probeLeaseMs} BETWEEN 5000 AND 600000`,
    ),
    check(
      'provider_circuit_policy_successes_to_close',
      sql`${table.halfOpenSuccessesToClose} BETWEEN 1 AND 20`,
    ),
    check('provider_circuit_policy_version_positive', sql`${table.version} >= 1`),
  ],
);

/**
 * The provider configuration revision (Phase 2.4, `PROVIDER_ADAPTER.md` §3a.2;
 * migration `0024`). One row. Increased only by database triggers, in the same
 * transaction as a change to channels, provider administrative columns,
 * capabilities or the circuit policy, which also `pg_notify` it — so it is
 * visible exactly when the change is, and announced only on commit.
 */
export const providerConfigurationRevision = pgTable(
  'provider_configuration_revision',
  {
    scope: text('scope').primaryKey().default('platform'),
    revision: bigint('revision', { mode: 'number' }).notNull().default(1),
    changedAt: tstz('changed_at').notNull().defaultNow(),
  },
  (table) => [
    check('provider_configuration_revision_singleton', sql`${table.scope} = 'platform'`),
    check('provider_configuration_revision_positive', sql`${table.revision} >= 1`),
  ],
);

/**
 * SMPP P1 (migration `0071`, ADR-013 amendment §2.1): the non-secret SMPP profile of an `smpp`
 * provider — transport, bind, timing, addressing and DLT TLV settings, validated in full by
 * `validateSmppProfile()` before it is written. It names no bind secret and no reference to one:
 * a CHECK refuses those top-level fields, and the sealed bind credential is a separate table read
 * only through the secrets module. Platform scope: read with `app_has_platform_scope()`, written
 * with `providers.manage`; no DELETE (a profile goes with its provider's soft deletion).
 */
export const providerSmppProfiles = pgTable(
  'provider_smpp_profiles',
  {
    providerId: uuid('provider_id')
      .primaryKey()
      .references(() => providers.id, { onDelete: 'restrict' }),
    profile: jsonb('profile').$type<Record<string, unknown>>().notNull(),
    /** +1 on every update (a trigger enforces exactly +1). */
    revision: integer('revision').notNull().default(1),
    updatedByUserId: uuid('updated_by_user_id').references(() => users.id, {
      onDelete: 'restrict',
    }),
    ...timestamps(),
  },
  (table) => [
    index('provider_smpp_profiles_updated_by_user_id_idx').on(table.updatedByUserId),
    check('provider_smpp_profiles_object', sql`jsonb_typeof(${table.profile}) = 'object'`),
    check('provider_smpp_profiles_bounded', sql`octet_length(${table.profile}::text) <= 16384`),
    check('provider_smpp_profiles_revision_positive', sql`${table.revision} >= 1`),
  ],
);
