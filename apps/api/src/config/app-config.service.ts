import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import type { AppEnvironment, Env } from './env.schema';
import { resolveOpenApiMode, type OpenApiMode } from '../openapi/openapi-mode';

/**
 * Typed accessor over validated configuration. Feature code injects this rather
 * than reading `process.env`, so every value it sees has passed validation.
 */
@Injectable()
export class AppConfigService {
  constructor(private readonly config: ConfigService<Env, true>) {}

  private get<K extends keyof Env>(key: K): Env[K] {
    return this.config.get(key, { infer: true });
  }

  get appEnv(): AppEnvironment {
    return this.get('APP_ENV');
  }

  get isProduction(): boolean {
    return this.appEnv === 'production';
  }

  get isTest(): boolean {
    return this.appEnv === 'test';
  }

  /**
   * The OpenAPI surface (Phase 1C.3 ADR, G1–G4): `off`, `public-development`
   * (`APP_ENV=development` with `OPENAPI_UI_ENABLED`) or `protected`.
   */
  get openApiMode(): OpenApiMode {
    return resolveOpenApiMode({ appEnv: this.appEnv, enabled: this.get('OPENAPI_UI_ENABLED') });
  }

  get serviceName(): string {
    return this.get('SERVICE_NAME');
  }

  get http() {
    return {
      host: this.get('API_HOST'),
      port: this.get('API_PORT'),
      globalPrefix: this.get('API_GLOBAL_PREFIX'),
      corsOrigins: this.get('CORS_ORIGINS'),
      trustedProxyHops: this.get('TRUSTED_PROXY_HOPS'),
      shutdownTimeoutMs: this.get('SHUTDOWN_TIMEOUT_SECONDS') * 1_000,
      openApiUiEnabled: this.get('OPENAPI_UI_ENABLED'),
    } as const;
  }

  get logging() {
    return {
      level: this.get('LOG_LEVEL'),
      pretty: this.get('LOG_PRETTY'),
    } as const;
  }

  get database() {
    return {
      appUrl: this.get('DATABASE_URL'),
      authUrl: this.get('DATABASE_AUTH_URL'),
      relayUrl: this.get('DATABASE_RELAY_URL'),
      dispatchUrl: this.get('DATABASE_DISPATCH_URL'),
      dispatchPassword: this.get('DATABASE_DISPATCH_PASSWORD'),
      deliveryUrl: this.get('DATABASE_DELIVERY_URL'),
      deliveryPassword: this.get('DATABASE_DELIVERY_PASSWORD'),
      poolMax: this.get('DATABASE_POOL_MAX'),
      idleTimeoutMs: this.get('DATABASE_POOL_IDLE_TIMEOUT_MS'),
      statementTimeoutMs: this.get('DATABASE_STATEMENT_TIMEOUT_MS'),
      ssl: this.get('DATABASE_SSL'),
    } as const;
  }

  get redis() {
    return {
      url: this.get('REDIS_URL'),
      keyPrefix: this.get('REDIS_KEY_PREFIX'),
    } as const;
  }

  get events() {
    return {
      brokers: this.get('KAFKA_BROKERS'),
      clientId: this.get('KAFKA_CLIENT_ID'),
      ssl: this.get('KAFKA_SSL'),
      topicPrefix: this.get('EVENT_TOPIC_PREFIX'),
      relayEnabled: this.get('OUTBOX_RELAY_ENABLED'),
      relayPollIntervalMs: this.get('OUTBOX_RELAY_POLL_INTERVAL_MS'),
      relayBatchSize: this.get('OUTBOX_RELAY_BATCH_SIZE'),
      relayMaxAttempts: this.get('OUTBOX_RELAY_MAX_ATTEMPTS'),
    } as const;
  }

  get dispatch() {
    return {
      workerEnabled: this.get('DISPATCH_WORKER_ENABLED'),
      pollIntervalMs: this.get('DISPATCH_WORKER_POLL_INTERVAL_MS'),
      batchSize: this.get('DISPATCH_WORKER_BATCH_SIZE'),
    } as const;
  }

  /** Phase 5.0: provider delivery-receipt ingestion (off by default). */
  get delivery() {
    return {
      webhooksEnabled: this.get('DELIVERY_WEBHOOKS_ENABLED'),
      ingressKeyPepperRef: this.get('WEBHOOK_INGRESS_KEY_PEPPER_REF'),
      simulatorSigningKeyRef: this.get('SIMULATOR_WEBHOOK_SIGNING_KEY_REF'),
      maxBodyBytes: this.get('WEBHOOK_MAX_BODY_BYTES'),
      keyRotationGraceSeconds: this.get('WEBHOOK_KEY_ROTATION_GRACE_SECONDS'),
      rateLimit: {
        windowSeconds: this.get('WEBHOOK_RATE_LIMIT_WINDOW_SECONDS'),
        globalMax: this.get('WEBHOOK_RATE_LIMIT_GLOBAL_MAX'),
        ipMax: this.get('WEBHOOK_RATE_LIMIT_IP_MAX'),
        providerMax: this.get('WEBHOOK_RATE_LIMIT_PROVIDER_MAX'),
        providerIpMax: this.get('WEBHOOK_RATE_LIMIT_PROVIDER_IP_MAX'),
      },
    } as const;
  }

  /** R-2 / R-1 / R-9: the generic SMPP adapter (off by default; non-production only). */
  get smpp() {
    return {
      adapterEnabled: this.get('SMPP_ADAPTER_ENABLED'),
      profileFile: this.get('SMPP_PROFILE_FILE'),
      credentialKekRef: this.get('PROVIDER_CREDENTIAL_KEK_REF'),
      previousCredentialKekRef: this.get('PROVIDER_CREDENTIAL_KEK_PREVIOUS_REF'),
      credentialKekFile: this.get('PROVIDER_CREDENTIAL_KEK_FILE'),
    } as const;
  }

  /** R-9: the numbers a real (non-simulator) provider may send to. Personal data: never log. */
  get realProviderPermittedRecipients(): readonly string[] {
    return this.get('REAL_PROVIDER_PERMITTED_RECIPIENTS');
  }

  get secrets() {
    return {
      backend: this.get('SECRETS_BACKEND'),
      jwtSecretRef: this.get('AUTH_JWT_SECRET_REF'),
    } as const;
  }

  get auth() {
    return {
      issuer: this.get('AUTH_JWT_ISSUER'),
      audience: this.get('AUTH_JWT_AUDIENCE'),
      accessTokenTtlSeconds: this.get('AUTH_ACCESS_TOKEN_TTL_SECONDS'),
      refreshTokenTtlSeconds: this.get('AUTH_REFRESH_TOKEN_TTL_SECONDS'),
      wsTicketTtlSeconds: this.get('AUTH_WS_TICKET_TTL_SECONDS'),
      maxSessionsPerUser: this.get('AUTH_MAX_SESSIONS_PER_USER'),
      argon2: {
        memoryCost: this.get('AUTH_ARGON2_MEMORY_KIB'),
        timeCost: this.get('AUTH_ARGON2_TIME_COST'),
        parallelism: this.get('AUTH_ARGON2_PARALLELISM'),
      },
    } as const;
  }

  /** Owner-run bootstrap only (ADR-003 D-1); never read by a request path. */
  get bootstrap() {
    return {
      email: this.get('AUTH_BOOTSTRAP_EMAIL'),
      passwordRef: this.get('AUTH_BOOTSTRAP_PASSWORD_REF'),
    } as const;
  }

  get rateLimit() {
    return {
      enabled: this.get('RATE_LIMIT_ENABLED'),
      defaultWindowSeconds: this.get('RATE_LIMIT_DEFAULT_WINDOW_SECONDS'),
      defaultMax: this.get('RATE_LIMIT_DEFAULT_MAX'),
      authWindowSeconds: this.get('RATE_LIMIT_AUTH_WINDOW_SECONDS'),
      authMax: this.get('RATE_LIMIT_AUTH_MAX'),
      refreshMax: this.get('RATE_LIMIT_REFRESH_MAX'),
      apiKeyFailureMax: this.get('RATE_LIMIT_API_KEY_FAILURE_MAX'),
    } as const;
  }

  /**
   * Phase 7 PR 7-4: funds reservation at submission (`BILLING_ENFORCEMENT_ENABLED`).
   * Phase 7 PR 7-6c: the dual-control threshold, `null` when unset (every resolution
   * then needs a second approver).
   */
  get billing() {
    return {
      enforcementEnabled: this.get('BILLING_ENFORCEMENT_ENABLED'),
      dualControlThresholdPaise: this.get('BILLING_DUAL_CONTROL_THRESHOLD_PAISE') ?? null,
    } as const;
  }

  /** Phase 8C PR 8C-3: the journey runner, off by default (`journeyRunnerProblems`). */
  get journeys() {
    return {
      runnerEnabled: this.get('JOURNEY_RUNNER_ENABLED'),
      runnerUrl: this.get('DATABASE_JOURNEY_URL'),
      pollIntervalMs: this.get('JOURNEY_RUNNER_POLL_INTERVAL_MS'),
      batchSize: this.get('JOURNEY_RUNNER_BATCH_SIZE'),
      perOrgLimit: this.get('JOURNEY_RUNNER_PER_ORG_LIMIT'),
      leaseSeconds: this.get('JOURNEY_RUNNER_LEASE_SECONDS'),
      eventIntakeEnabled: this.get('JOURNEY_EVENT_INTAKE_ENABLED'),
      schedulerEnabled: this.get('JOURNEY_SCHEDULER_ENABLED'),
    } as const;
  }

  /** Release 1 (CTO decision G-1): message sending and outbound execution switched off. */
  get release() {
    return { messagingDisabled: this.get('RELEASE_MESSAGING_DISABLED') } as const;
  }

  /** Phase 8B PR 8B-3b: the campaign executor, off by default (`campaignDispatchProblems`). */
  get campaigns() {
    return {
      dispatchEnabled: this.get('CAMPAIGN_DISPATCH_ENABLED'),
      executorUrl: this.get('DATABASE_CAMPAIGN_URL'),
      pollIntervalMs: this.get('CAMPAIGN_DISPATCH_POLL_INTERVAL_MS'),
      batchSize: this.get('CAMPAIGN_DISPATCH_BATCH_SIZE'),
      perOrgLimit: this.get('CAMPAIGN_DISPATCH_PER_ORG_LIMIT'),
      leaseSeconds: this.get('CAMPAIGN_DISPATCH_LEASE_SECONDS'),
    } as const;
  }

  get sms() {
    return {
      templateVariableMaxLength: this.get('SMS_TEMPLATE_VARIABLE_MAX_LENGTH'),
      /** Server segment ceiling, 1..10 (D5/E); 1 = single-part pilot. */
      maxSegments: this.get('SMS_MAX_SEGMENTS'),
    } as const;
  }

  get observability() {
    return {
      otelEnabled: this.get('OTEL_ENABLED'),
      otelEndpoint: this.get('OTEL_EXPORTER_OTLP_ENDPOINT'),
      tracesSamplerRatio: this.get('OTEL_TRACES_SAMPLER_RATIO'),
      metricsEnabled: this.get('METRICS_ENABLED'),
      metricsPath: this.get('METRICS_PATH'),
    } as const;
  }
}
