/**
 * `npm run provider-credential:seal -w @acc/api -- --reference <backend:locator> --secret-stdin [--kek-id <kid>] [--protocol smpp]`
 *
 * R-1 Security Remediation (03-Dec-2026): seals one provider credential into an `accpc2`
 * fixed-length padded envelope for its reference (`docs/PROVIDER_CREDENTIAL_SEALING.md`).
 *
 *  - The credential is read from stdin only (never argv, the environment or a prompt), so it
 *    does not appear in a process listing or shell history. Interactive entry is refused.
 *  - Stdin input is size-bounded (`SEAL_STDIN_MAX_BYTES = 1024`) and all transient stdin/KEK
 *    buffers are zeroised in `finally`.
 *  - Unexpected arguments report only a safe flag name (never `--flag=<value>` or bare values).
 *  - Supports `--protocol smpp` to reject non-SMPP credentials (>8 chars / non-printable ASCII)
 *    before sealing, and `--kek-id` (or `<kid>:<key>`) for explicit key-rotation identification.
 *  - stdout carries the sealed envelope and nothing else; errors go to stderr as fixed messages.
 */
import { EnvFileSecretsAdapter, EnvSecretsAdapter } from '../secrets/env-secrets.adapter';
import {
  PROVIDER_CREDENTIAL_KEK_ID,
  PROVIDER_CREDENTIAL_REFERENCE,
  ProviderCredentialSealError,
  sealProviderCredential,
  withDecodedKeks,
} from '../secrets/provider-credential-seal';
import { parseSecretReference, type SecretsPort } from '../secrets/secrets.port';

/** Maximum bytes read from stdin: a credential is at most 256 bytes once sealed (R1-F2). */
export const SEAL_STDIN_MAX_BYTES = 1024;
const SMPP_PASSWORD = /^[\x20-\x7e]{1,8}$/;

export class SealCommandError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SealCommandError';
  }
}

export interface SealArguments {
  readonly reference: string;
  readonly kekId?: string;
  readonly protocol?: 'smpp';
}

/**
 * An unexpected argument as it may be shown: only a plain flag name, never a value, so neither
 * `--secret=<value>` nor a bare value reaches stderr (review finding R1-F1).
 */
function describeArgument(arg: string): string {
  const flag = arg.split('=', 1)[0]!;
  if (!/^--[a-z][a-z-]{0,30}$/.test(flag)) return '(value withheld)';
  return arg.includes('=') ? `${flag}=(value withheld)` : flag;
}

/** `--reference <ref> --secret-stdin [--kek-id <kid>] [--protocol smpp]`, nothing else. */
export function parseSealArguments(argv: readonly string[]): SealArguments {
  let reference: string | undefined;
  let secretStdin = false;
  let kekId: string | undefined;
  let protocol: 'smpp' | undefined;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '--secret-stdin') {
      secretStdin = true;
    } else if (arg === '--reference' && argv[i + 1] !== undefined) {
      reference = argv[++i]!;
    } else if (arg === '--kek-id' && argv[i + 1] !== undefined) {
      kekId = argv[++i]!;
    } else if (arg === '--protocol' && argv[i + 1] !== undefined) {
      const value = argv[++i]!;
      if (value !== 'smpp') {
        throw new SealCommandError('--protocol supports smpp only');
      }
      protocol = value;
    } else {
      throw new SealCommandError(`unexpected argument ${describeArgument(arg)}`);
    }
  }
  if (!secretStdin) {
    throw new SealCommandError('--secret-stdin is required: the credential is read from stdin');
  }
  if (!reference || !PROVIDER_CREDENTIAL_REFERENCE.test(reference)) {
    throw new SealCommandError('--reference must be a <backend>:<locator> reference');
  }
  if (kekId !== undefined && !PROVIDER_CREDENTIAL_KEK_ID.test(kekId)) {
    throw new SealCommandError('--kek-id must match [a-z0-9][a-z0-9_-]{0,31}');
  }
  return {
    reference,
    ...(kekId !== undefined ? { kekId } : {}),
    ...(protocol !== undefined ? { protocol } : {}),
  };
}

/** Reads stdin up to `SEAL_STDIN_MAX_BYTES`, strips trailing EOL, refuses TTY, zeroes buffers. */
export async function readSecret(stream: NodeJS.ReadableStream): Promise<string> {
  if ((stream as NodeJS.ReadStream).isTTY) {
    throw new SealCommandError('pipe the credential on stdin; interactive entry is not supported');
  }
  const chunks: Buffer[] = [];
  let combined: Buffer | undefined;
  let size = 0;
  try {
    for await (const raw of stream) {
      const chunk =
        typeof raw === 'string'
          ? Buffer.from(raw, 'utf8')
          : Buffer.isBuffer(raw)
            ? Buffer.from(raw)
            : Buffer.from(raw);
      size += chunk.length;
      if (size > SEAL_STDIN_MAX_BYTES) {
        chunk.fill(0);
        throw new SealCommandError(`stdin must be at most ${SEAL_STDIN_MAX_BYTES} bytes`);
      }
      chunks.push(chunk);
    }
    combined = Buffer.concat(chunks);
    return combined.toString('utf8').replace(/\r?\n$/, '');
  } finally {
    for (const c of chunks) c.fill(0);
    combined?.fill(0);
  }
}

export interface SealWithKekOptions {
  readonly kekId?: string;
  readonly protocol?: 'smpp';
}

/**
 * Seals `secret` for `reference` with `kekReference` resolved through `secrets`.
 * Both references must name the port's backend; transient KEK buffers are zeroised in `finally`.
 */
export async function sealWithConfiguredKek(
  secrets: SecretsPort,
  kekReference: string | undefined,
  reference: string,
  secret: string,
  options?: SealWithKekOptions,
): Promise<string> {
  if (!kekReference || !PROVIDER_CREDENTIAL_REFERENCE.test(kekReference)) {
    throw new SealCommandError(
      'PROVIDER_CREDENTIAL_KEK_REF must be a <backend>:<locator> reference',
    );
  }
  if (!PROVIDER_CREDENTIAL_REFERENCE.test(reference)) {
    throw new SealCommandError('--reference must be a <backend>:<locator> reference');
  }
  if (reference === kekReference) {
    throw new SealCommandError('--reference must not be the key-encryption key reference');
  }
  if (options?.protocol === 'smpp' && !SMPP_PASSWORD.test(secret)) {
    throw new SealCommandError('the SMPP bind password must be 1 to 8 printable ASCII characters');
  }
  for (const ref of [reference, kekReference]) {
    if (parseSecretReference(ref).backend !== secrets.backend.toLowerCase()) {
      throw new SealCommandError('a reference names another secrets backend');
    }
  }
  let kekText: string;
  try {
    kekText = await secrets.resolve(kekReference);
  } catch {
    throw new SealCommandError('the key-encryption key could not be resolved');
  }
  try {
    return withDecodedKeks(
      [{ text: kekText, ...(options?.kekId !== undefined ? { kid: options.kekId } : {}) }],
      ([kek]) => sealProviderCredential(kek!, reference, secret),
    );
  } catch (e) {
    throw new SealCommandError(
      e instanceof ProviderCredentialSealError ? e.message : 'the credential could not be sealed',
    );
  }
}

async function main(): Promise<void> {
  const args = parseSealArguments(process.argv.slice(2));
  const backend = (process.env.SECRETS_BACKEND ?? 'env').trim().toLowerCase();
  if (backend !== 'env') {
    throw new SealCommandError('only the env secrets backend is implemented');
  }
  const secret = await readSecret(process.stdin);
  const kekId = args.kekId ?? process.env.PROVIDER_CREDENTIAL_KEK_ID;
  const kekFile = process.env.PROVIDER_CREDENTIAL_KEK_FILE?.trim();
  const kekPort = kekFile ? new EnvFileSecretsAdapter(kekFile) : new EnvSecretsAdapter();
  const envelope = await sealWithConfiguredKek(
    kekPort,
    process.env.PROVIDER_CREDENTIAL_KEK_REF,
    args.reference,
    secret,
    {
      ...(kekId !== undefined ? { kekId } : {}),
      ...(args.protocol !== undefined ? { protocol: args.protocol } : {}),
    },
  );
  process.stdout.write(`${envelope}\n`);
}

if (require.main === module) {
  main().catch((error: unknown) => {
    process.stderr.write(
      `${error instanceof SealCommandError ? error.message : 'sealing failed'}\n`,
    );
    process.exitCode = 1;
  });
}
