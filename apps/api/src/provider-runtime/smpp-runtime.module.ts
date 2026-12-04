/**
 * R-2 (CTO authorisation 03-Dec-2026) — the deployment plane of the generic SMPP adapter: the
 * one place that reads the SMPP runtime configuration document and holds the secrets port(s) for
 * provider credentials and KEKs. Provider code receives only the `SMPP_RUNTIME` token
 * (`provider-adapters/smpp/smpp-runtime.ts`), as the simulator receives its key source
 * (`webhooks/webhook-key-material.module.ts`, D-2).
 *
 *  - `SMPP_ADAPTER_ENABLED=false` (default): `DISABLED_SMPP_RUNTIME`; nothing is read.
 *  - Enabled: `SMPP_PROFILE_FILE` is read once at start-up and parsed strictly
 *    (`parseSmppRuntimeConfig`); every `credentialRef` must name the configured secrets backend.
 *    Any problem refuses the start (fail closed), with errors that never quote a value.
 *  - Credentials resolve through `ProviderCredentialCache` (60 s, `accpc2` sealed envelopes only, R-1)
 *    with current KEK `PROVIDER_CREDENTIAL_KEK_REF` and optional `PROVIDER_CREDENTIAL_KEK_PREVIOUS_REF`.
 *  - When `PROVIDER_CREDENTIAL_KEK_FILE` is set, KEKs resolve from an isolated `EnvFileSecretsAdapter`
 *    trust plane (`kekSecrets`) separate from `SECRETS_PORT`.
 *  - Sessions start only on an instance that runs the dispatch worker (R-8, `SmppLifecycle`).
 */
import { readFileSync, statSync } from 'node:fs';

import { Global, Module } from '@nestjs/common';

import { AppConfigService } from '../config/app-config.service';
import {
  parseSmppRuntimeConfig,
  SMPP_RUNTIME_CONFIG_MAX_BYTES,
} from '../provider-adapters/smpp/runtime-config';
import {
  DISABLED_SMPP_RUNTIME,
  SMPP_RUNTIME,
  type SmppRuntime,
} from '../provider-adapters/smpp/smpp-runtime';
import { EnvFileSecretsAdapter } from '../secrets/env-secrets.adapter';
import { ProviderCredentialCache } from '../secrets/provider-credential';
import { parseSecretReference, SECRETS_PORT, type SecretsPort } from '../secrets/secrets.port';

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

function backendOfRef(ref: string): string | null {
  try {
    return parseSecretReference(ref).backend;
  } catch {
    return null;
  }
}

/** Builds the runtime from configuration; pure apart from injected readers / KEK secret source. */
export function buildSmppRuntime(
  config: AppConfigService,
  secrets: SecretsPort,
  readDocument: (path: string) => string = readSmppRuntimeDocument,
  now: () => number = () => performance.now(),
  kekSecrets?: SecretsPort,
): SmppRuntime {
  const {
    adapterEnabled,
    profileFile,
    credentialKekRef,
    previousCredentialKekRef,
    credentialKekFile,
  } = config.smpp;
  if (!adapterEnabled) return DISABLED_SMPP_RUNTIME;
  // validateEnv already requires both when enabled; checked again so this cannot be bypassed.
  if (!profileFile || !credentialKekRef) {
    throw new SmppRuntimeConfigurationError([
      'SMPP_PROFILE_FILE and PROVIDER_CREDENTIAL_KEK_REF are required when SMPP is enabled',
    ]);
  }
  if (previousCredentialKekRef !== undefined && previousCredentialKekRef === credentialKekRef) {
    throw new SmppRuntimeConfigurationError([
      'PROVIDER_CREDENTIAL_KEK_PREVIOUS_REF must differ from PROVIDER_CREDENTIAL_KEK_REF',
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

  let effectiveKekSecrets = kekSecrets;
  if (!effectiveKekSecrets && credentialKekFile) {
    try {
      const filePort = new EnvFileSecretsAdapter(credentialKekFile);
      filePort.verifyReadable();
      effectiveKekSecrets = filePort;
    } catch (error) {
      throw new SmppRuntimeConfigurationError([
        error instanceof Error
          ? error.message
          : 'PROVIDER_CREDENTIAL_KEK_FILE cannot be initialized',
      ]);
    }
  }

  const kekBackendExpected = (effectiveKekSecrets ?? secrets).backend.toLowerCase();
  // Review R2-F1: the key-encryption keys are checked at start-up too, not at the first bind.
  if (backendOfRef(credentialKekRef) !== kekBackendExpected) {
    throw new SmppRuntimeConfigurationError([
      'PROVIDER_CREDENTIAL_KEK_REF must be a reference on the configured KEK secrets backend',
    ]);
  }
  if (
    previousCredentialKekRef !== undefined &&
    backendOfRef(previousCredentialKekRef) !== kekBackendExpected
  ) {
    throw new SmppRuntimeConfigurationError([
      'PROVIDER_CREDENTIAL_KEK_PREVIOUS_REF must be a reference on the configured KEK secrets backend',
    ]);
  }
  const selfReferential = [...parsed.providers.values()].some(
    ({ smpp }) =>
      smpp.credentialRef === credentialKekRef ||
      (previousCredentialKekRef !== undefined && smpp.credentialRef === previousCredentialKekRef),
  );
  if (selfReferential) {
    throw new SmppRuntimeConfigurationError([
      'provider credentialRef must not equal a key-encryption key reference',
    ]);
  }

  return Object.freeze({
    enabled: true,
    warmOnStart: config.dispatch.workerEnabled,
    providers: parsed.providers,
    bindSecrets: new ProviderCredentialCache(secrets, {
      now,
      kekReference: credentialKekRef,
      ...(previousCredentialKekRef !== undefined
        ? { previousKekReference: previousCredentialKekRef }
        : {}),
      ...(effectiveKekSecrets !== undefined ? { kekSecrets: effectiveKekSecrets } : {}),
    }),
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
