import { Injectable, Optional } from '@nestjs/common';

import { parseSecretReference, SecretResolutionError, type SecretsPort } from './secrets.port';

export interface EnvSecretsAdapterOptions {
  readonly now?: () => number;
  readonly ttlMs?: number;
}

/**
 * Development/test/QA secrets backend: resolves `env:VAR_NAME` from the process
 * environment.
 *
 * This backend is rejected at startup when `APP_ENV=production`
 * (`config/env.schema.ts`), because `SECURITY.md` §3 requires production secret
 * material to live in a secrets manager rather than the environment.
 */
@Injectable()
export class EnvSecretsAdapter implements SecretsPort {
  readonly backend = 'env';

  private readonly cache = new Map<string, { readonly at: number; readonly value: string }>();
  private readonly now: () => number;
  private readonly ttlMs: number | null;

  constructor(@Optional() options?: EnvSecretsAdapterOptions) {
    this.now = options?.now ?? (() => Date.now());
    this.ttlMs =
      options?.ttlMs !== undefined && Number.isFinite(options.ttlMs) && options.ttlMs >= 0
        ? options.ttlMs
        : null;
  }

  async resolve(reference: string): Promise<string> {
    const now = this.now();
    const cached = this.cache.get(reference);
    if (cached !== undefined && (this.ttlMs === null || now - cached.at < this.ttlMs)) {
      return cached.value;
    }
    this.cache.delete(reference);

    const { backend, locator } = parseSecretReference(reference);
    if (backend !== this.backend) {
      throw new SecretResolutionError(
        reference,
        `this deployment is configured with the "${this.backend}" secrets backend`,
      );
    }

    const value = process.env[locator];
    if (value === undefined || value.trim() === '') {
      throw new SecretResolutionError(reference, `environment variable ${locator} is not set`);
    }
    if (value.length < 32) {
      throw new SecretResolutionError(
        reference,
        `environment variable ${locator} is shorter than the 32-character minimum`,
      );
    }

    if (this.ttlMs === null || this.ttlMs > 0) {
      this.cache.set(reference, { at: now, value });
    }
    return value;
  }

  /** Drops one cached environment resolution (`CR-6`). */
  invalidate(reference: string): void {
    this.cache.delete(reference);
  }

  /** Drops all cached environment resolutions. */
  invalidateAll(): void {
    this.cache.clear();
  }
}
