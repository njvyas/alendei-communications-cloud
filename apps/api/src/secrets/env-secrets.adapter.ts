import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
} from 'node:fs';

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
    return parseKekFile(readKekFileNoFollow(this.filePath));
  }
}

/**
 * `O_NOFOLLOW` where the platform defines it (Linux, macOS, the BSDs); undefined on Windows.
 * `O_NONBLOCK` keeps a FIFO or device planted at the path from blocking the open; it has no
 * effect on a regular file, and anything that is not one is refused after `fstat`.
 */
export const KEK_FILE_NOFOLLOW_SUPPORTED = typeof fsConstants.O_NOFOLLOW === 'number';
const KEK_FILE_OPEN_FLAGS =
  fsConstants.O_RDONLY |
  (KEK_FILE_NOFOLLOW_SUPPORTED ? fsConstants.O_NOFOLLOW : 0) |
  (typeof fsConstants.O_NONBLOCK === 'number' ? fsConstants.O_NONBLOCK : 0);

/**
 * P0-REV-04: reads the KEK file through one descriptor, so the object checked is the object
 * read (no `lstat`-then-`readFile` race).
 *
 *  1. `open(path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK)`: a symlink as the last path component
 *     fails at open (ELOOP on Linux and macOS; EMLINK on FreeBSD).
 *  2. `fstat(fd)`: a regular file, exactly one hard link, no group or world permission bits
 *     (POSIX), at most 64 KiB.
 *  3. Reads through the descriptor, bounded: growth after `fstat` is refused, not truncated.
 *
 * Platform limits (documented in `docs/PROVIDER_CREDENTIAL_SEALING.md`): `O_NOFOLLOW` covers
 * the last path component only, so parent directories must be root-owned and not writable by
 * the service user; on Windows, where `O_NOFOLLOW` does not exist and mode bits do not express
 * ACLs, the symlink check falls back to `lstat` before open (a residual race) and the permission
 * check is skipped. Error messages are fixed and never contain file contents.
 */
export function readKekFileNoFollow(filePath: string): string {
  if (!KEK_FILE_NOFOLLOW_SUPPORTED) {
    let pre: ReturnType<typeof lstatSync>;
    try {
      pre = lstatSync(filePath);
    } catch {
      throw new Error('KEK secret file cannot be read as a regular file');
    }
    if (pre.isSymbolicLink()) throw new Error('KEK secret file must be a regular non-symlink file');
  }
  let fd: number;
  try {
    fd = openSync(filePath, KEK_FILE_OPEN_FLAGS);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === 'ELOOP' || code === 'EMLINK') {
      throw new Error('KEK secret file must be a regular non-symlink file');
    }
    throw new Error('KEK secret file cannot be read as a regular file');
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error('KEK secret file must be a regular non-symlink file');
    if (stat.nlink !== 1) throw new Error('KEK secret file must have exactly one hard link');
    if (process.platform !== 'win32' && (stat.mode & 0o077) !== 0) {
      throw new Error('KEK secret file permissions must disallow group and world access');
    }
    if (stat.size > KEK_FILE_MAX_BYTES) {
      throw new Error(`KEK secret file must be at most ${KEK_FILE_MAX_BYTES} bytes`);
    }
    const buffer = Buffer.alloc(KEK_FILE_MAX_BYTES + 1);
    let length = 0;
    try {
      for (;;) {
        const n = readSync(fd, buffer, length, buffer.length - length, null);
        if (n === 0) break;
        length += n;
        if (length > KEK_FILE_MAX_BYTES) {
          throw new Error(`KEK secret file must be at most ${KEK_FILE_MAX_BYTES} bytes`);
        }
      }
      return buffer.toString('utf8', 0, length);
    } catch (error) {
      if (error instanceof Error && error.message.startsWith('KEK secret file')) throw error;
      throw new Error('KEK secret file cannot be read');
    } finally {
      buffer.fill(0);
    }
  } finally {
    closeSync(fd);
  }
}

/**
 * P0-REV-04: parses `KEY=VALUE` lines and fails closed. Blank lines and `#` comments are
 * skipped; any other line must be `NAME=value` with a POSIX-style name, optionally with the
 * whole value in matching single or double quotes. A malformed line, an unterminated quote or a
 * repeated name refuses the whole file. Errors name the line number only, never its content.
 */
export function parseKekFile(content: string): ReadonlyMap<string, string> {
  const map = new Map<string, string>();
  const lines = content.split(/\r?\n/);
  lines.forEach((rawLine, index) => {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith('#')) return;
    const at = `KEK secret file line ${index + 1}`;
    const eq = line.indexOf('=');
    const key = eq > 0 ? line.slice(0, eq).trim() : '';
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      throw new Error(`${at} is malformed: expected NAME=value`);
    }
    let value = line.slice(eq + 1).trim();
    const quote = value[0];
    if (quote === '"' || quote === "'") {
      if (value.length < 2 || !value.endsWith(quote) || value.slice(1, -1).includes(quote)) {
        throw new Error(`${at} has an unterminated or embedded quote`);
      }
      value = value.slice(1, -1);
    } else if (/["']/.test(value)) {
      throw new Error(`${at} has an unterminated or embedded quote`);
    }
    if (map.has(key)) throw new Error(`${at} repeats a name defined earlier`);
    map.set(key, value);
  });
  return map;
}
