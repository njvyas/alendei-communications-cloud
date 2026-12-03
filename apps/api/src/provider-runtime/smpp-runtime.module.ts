/**
 * R-2 (CTO authorisation 03-Dec-2026) — the deployment plane of the generic SMPP adapter: the
 * one place that reads the SMPP runtime configuration document and holds the secrets port for
 * provider credentials. Provider code receives only the `SMPP_RUNTIME` token
 * (`provider-adapters/smpp/smpp-runtime.ts`), as the simulator receives its key source
 * (`webhooks/webhook-key-material.module.ts`, D-2).
 *
 *  - `SMPP_ADAPTER_ENABLED=false` (default): `DISABLED_SMPP_RUNTIME`; nothing is read.
 *  - Enabled: `SMPP_PROFILE_FILE` is read once at start-up and parsed strictly
 *    (`parseSmppRuntimeConfig`); every `credentialRef` must name the configured secrets backend.
 *    Any problem refuses the start (fail closed), with errors that never quote a value.
 *  - Credentials resolve through `ProviderCredentialCache` (60 s, sealed envelopes only, R-1)
 *    with the key-encryption key named by `PROVIDER_CREDENTIAL_KEK_REF`.
 *  - Sessions start only on an instance that runs the dispatch worker (R-8, `SmppLifecycle`).
 */
import { readFileSync, statSync } from 'node:fs';

import { Global, Module } from '@nestjs/common';

import { AppConfigService } from '../config/app-config.service';
import { parseSecretReference } from '../secrets/secrets.port';
import { ProviderCredentialCache } from '../secrets/provider-credential';
import { SECRETS_PORT, type SecretsPort } from '../secrets/secrets.port';
import {
  parseSmppRuntimeConfig,
  SMPP_RUNTIME_CONFIG_MAX_BYTES,
} from '../provider-adapters/smpp/runtime-config';
import {
  DISABLED_SMPP_RUNTIME,
  SMPP_RUNTIME,
  type SmppRuntime,
} from '../provider-adapters/smpp/smpp-runtime';

export class SmppRuntimeConfigurationError extends Error {
  constructor(readonly problems: readonly string[]) {
    super(`Invalid SMPP runtime configuration:\n  - ${problems.join('\n  - ')}`);
    this.name = 'SmppRuntimeConfigurationError';
  }
}

/** Reads the document; refuses a missing, non-regular or oversized file. */
export function readSmppRuntimeDocument(path: string): string {
  let size: number;
  try {
    const stat = statSync(path);
    if (!stat.isFile()) throw new Error('not a file');
    size = stat.size;
  } catch {
    throw new SmppRuntimeConfigurationError(['SMPP_PROFILE_FILE cannot be read as a file']);
  }
  if (size > SMPP_RUNTIME_CONFIG_MAX_BYTES) {
    throw new SmppRuntimeConfigurationError([
      `SMPP_PROFILE_FILE must be at most ${SMPP_RUNTIME_CONFIG_MAX_BYTES} bytes`,
    ]);
  }
  try {
    return readFileSync(path, 'utf8');
  } catch {
    throw new SmppRuntimeConfigurationError(['SMPP_PROFILE_FILE cannot be read as a file']);
  }
}

/** Builds the runtime from configuration; pure apart from the injected file reader. */
export function buildSmppRuntime(
  config: AppConfigService,
  secrets: SecretsPort,
  readDocument: (path: string) => string = readSmppRuntimeDocument,
  now: () => number = () => performance.now(),
): SmppRuntime {
  const { adapterEnabled, profileFile, credentialKekRef } = config.smpp;
  if (!adapterEnabled) return DISABLED_SMPP_RUNTIME;
  // validateEnv already requires both when enabled; checked again so this cannot be bypassed.
  if (!profileFile || !credentialKekRef) {
    throw new SmppRuntimeConfigurationError([
      'SMPP_PROFILE_FILE and PROVIDER_CREDENTIAL_KEK_REF are required when SMPP is enabled',
    ]);
  }
  const parsed = parseSmppRuntimeConfig(readDocument(profileFile));
  if (!parsed.ok) throw new SmppRuntimeConfigurationError(parsed.errors);
  const backend = secrets.backend.toLowerCase();
  const mismatched = [...parsed.providers.values()].filter(
    ({ smpp }) => parseSecretReference(smpp.credentialRef).backend !== backend,
  ).length;
  if (mismatched > 0) {
    throw new SmppRuntimeConfigurationError([
      `${mismatched} credentialRef(s) name another secrets backend than SECRETS_BACKEND`,
    ]);
  }
  // Review R2-F1: the key-encryption key is checked at start-up too, not at the first bind.
  let kekBackend: string | null;
  try {
    kekBackend = parseSecretReference(credentialKekRef).backend;
  } catch {
    kekBackend = null;
  }
  if (kekBackend !== backend) {
    throw new SmppRuntimeConfigurationError([
      'PROVIDER_CREDENTIAL_KEK_REF must be a reference on the SECRETS_BACKEND backend',
    ]);
  }
  return Object.freeze({
    enabled: true,
    warmOnStart: config.dispatch.workerEnabled,
    providers: parsed.providers,
    bindSecrets: new ProviderCredentialCache(secrets, { now, kekReference: credentialKekRef }),
  });
}

@Global()
@Module({
  providers: [
    {
      provide: SMPP_RUNTIME,
      inject: [AppConfigService, SECRETS_PORT],
      useFactory: (config: AppConfigService, secrets: SecretsPort): SmppRuntime =>
        buildSmppRuntime(config, secrets),
    },
  ],
  exports: [SMPP_RUNTIME],
})
export class SmppRuntimeModule {}
