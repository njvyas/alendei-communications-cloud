import { lstatSync, readFileSync } from 'node:fs';

import { Injectable, Optional } from '@nestjs/common';

import { parseSecretReference, SecretResolutionError, type SecretsPort } from './secrets.port';

export interface EnvSecretsAdapterOptions {
  readonly now?: () => number;
  readonly ttlMs?: number;
}

const MIN_SECRET_LENGTH = 32;
const KEK_FILE_MAX_BYTES = 64 * 1024;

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
    if (value.length < MIN_SECRET_LENGTH) {
      throw new SecretResolutionError(
        reference,
        `environment variable ${locator} is shorter than the ${MIN_SECRET_LENGTH}-character minimum`,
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

/**
 * Isolated file-backed `SecretsPort` for KEK trust-plane separation.
 * Reads `KEY=VALUE` entries from a separate mounted file outside `process.env` / `release.env`,
 * enforces the same 32-character minimum, and supports cache invalidation for live KEK rotation.
 */
export class EnvFileSecretsAdapter implements SecretsPort {
  readonly backend = 'env';

  private readonly filePath: string;
  private readonly cache = new Map<string, { readonly at: number; readonly value: string }>();
  private readonly now: () => number;
  private readonly ttlMs: number | null;
  private parsed: ReadonlyMap<string, string> | null = null;

  constructor(filePath: string, options?: EnvSecretsAdapterOptions) {
    if (!filePath.startsWith('/')) {
      throw new Error('KEK secret file path must be absolute');
    }
    this.filePath = filePath;
    this.now = options?.now ?? (() => Date.now());
    this.ttlMs =
      options?.ttlMs !== undefined && Number.isFinite(options.ttlMs) && options.ttlMs >= 0
        ? options.ttlMs
        : null;
  }

  /** Validates file readability eagerly at startup without keeping sensitive contents in errors. */
  verifyReadable(): void {
    this.#loadEntries();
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
        `isolated KEK store supports only "${this.backend}" references`,
      );
    }

    const entries = this.parsed ?? this.#loadEntries();
    this.parsed = entries;
    const value = entries.get(locator);
    if (value === undefined || value.trim() === '') {
      throw new SecretResolutionError(reference, `KEK variable ${locator} is not set in key file`);
    }
    if (value.length < MIN_SECRET_LENGTH) {
      throw new SecretResolutionError(
        reference,
        `KEK variable ${locator} is shorter than the ${MIN_SECRET_LENGTH}-character minimum`,
      );
    }

    if (this.ttlMs === null || this.ttlMs > 0) {
      this.cache.set(reference, { at: now, value });
    }
    return value;
  }

  invalidate(reference: string): void {
    this.cache.delete(reference);
    this.parsed = null;
  }

  invalidateAll(): void {
    this.cache.clear();
    this.parsed = null;
  }

  #loadEntries(): ReadonlyMap<string, string> {
    let stat: ReturnType<typeof lstatSync>;
    try {
      stat = lstatSync(this.filePath);
    } catch {
      throw new Error('KEK secret file cannot be read as a regular file');
    }
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new Error('KEK secret file must be a regular non-symlink file');
    }
    if (process.platform !== 'win32' && (stat.mode & 0o077) !== 0) {
      throw new Error('KEK secret file permissions must disallow group and world access');
    }
    const size = stat.size;
    if (size > KEK_FILE_MAX_BYTES) {
      throw new Error(`KEK secret file must be at most ${KEK_FILE_MAX_BYTES} bytes`);
    }
    let content: string;
    try {
      content = readFileSync(this.filePath, 'utf8');
    } catch {
      throw new Error('KEK secret file cannot be read');
    }
    const map = new Map<string, string>();
    for (const rawLine of content.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (line.length === 0 || line.startsWith('#')) continue;
      const eq = line.indexOf('=');
      if (eq <= 0) continue;
      const key = line.slice(0, eq).trim();
      let val = line.slice(eq + 1).trim();
      if (
        val.length >= 2 &&
        ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'")))
      ) {
        val = val.slice(1, -1);
      }
      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
        map.set(key, val);
      }
    }
    return map;
  }
}
