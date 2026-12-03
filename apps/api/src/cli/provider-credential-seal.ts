/**
 * `npm run provider-credential:seal -w @acc/api -- --reference <backend:locator> --secret-stdin`
 *
 * R-1 (CTO authorisation 03-Dec-2026): seals one provider credential for its reference, so it
 * is never stored in plaintext (`docs/PROVIDER_CREDENTIAL_SEALING.md`).
 *
 *  - The credential is read from stdin only (never argv, the environment or a prompt), so it
 *    does not appear in a process listing or shell history. Interactive entry is refused.
 *  - The key-encryption key is resolved through the configured secrets backend from
 *    `PROVIDER_CREDENTIAL_KEK_REF`, exactly as the running service resolves it.
 *  - stdout carries the sealed envelope and nothing else; it is for the operator to place in
 *    the secrets backend under the same reference. Refusals go to stderr as fixed messages
 *    that never contain the credential, the key or the envelope; any refusal exits 1.
 *
 * Holding the KEK and the plaintext together is the operator's privileged step: run it on the
 * host that holds the KEK, by the person authorised to provision the credential.
 */
import { EnvSecretsAdapter } from '../secrets/env-secrets.adapter';
import { PROVIDER_CREDENTIAL_REFERENCE } from '../secrets/provider-credential';
import {
  decodeProviderCredentialKek,
  ProviderCredentialSealError,
  sealProviderCredential,
} from '../secrets/provider-credential-seal';
import { parseSecretReference, type SecretsPort } from '../secrets/secrets.port';

export class SealCommandError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SealCommandError';
  }
}

export interface SealArguments {
  readonly reference: string;
}

/** Maximum bytes read from stdin: a credential is at most 256 bytes once sealed (R1-F2). */
export const SEAL_STDIN_MAX_BYTES = 1024;

/**
 * An unexpected argument as it may be shown: only a plain flag name, never a value, so neither
 * `--secret=<value>` nor a bare value reaches stderr (review finding R1-F1).
 */
function describeArgument(arg: string): string {
  const flag = arg.split('=', 1)[0]!;
  if (!/^--[a-z][a-z-]{0,30}$/.test(flag)) return '(value withheld)';
  return arg.includes('=') ? `${flag}=(value withheld)` : flag;
}

/** `--reference <ref> --secret-stdin`, nothing else (a value passed as an argument is refused). */
export function parseSealArguments(argv: readonly string[]): SealArguments {
  let reference: string | undefined;
  let secretStdin = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '--secret-stdin') secretStdin = true;
    else if (arg === '--reference' && argv[i + 1] !== undefined) reference = argv[++i]!;
    else throw new SealCommandError(`unexpected argument ${describeArgument(arg)}`);
  }
  if (!secretStdin) {
    throw new SealCommandError('--secret-stdin is required: the credential is read from stdin');
  }
  if (!reference || !PROVIDER_CREDENTIAL_REFERENCE.test(reference)) {
    throw new SealCommandError('--reference must be a <backend>:<locator> reference');
  }
  return { reference };
}

/** Reads stdin to its end and removes one trailing line ending; refuses a terminal. */
export async function readSecret(stream: NodeJS.ReadableStream): Promise<string> {
  if ((stream as NodeJS.ReadStream).isTTY) {
    throw new SealCommandError('pipe the credential on stdin; interactive entry is not supported');
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of stream) {
    const buffer = Buffer.from(chunk as Buffer);
    size += buffer.length;
    if (size > SEAL_STDIN_MAX_BYTES) {
      for (const c of chunks) c.fill(0);
      buffer.fill(0);
      throw new SealCommandError(`stdin must be at most ${SEAL_STDIN_MAX_BYTES} bytes`);
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks)
    .toString('utf8')
    .replace(/\r?\n$/, '');
}

/**
 * Seals `secret` for `reference` with the KEK named by `kekReference`, resolved through
 * `secrets`. Both references must name the port's backend.
 */
export async function sealWithConfiguredKek(
  secrets: SecretsPort,
  kekReference: string | undefined,
  reference: string,
  secret: string,
): Promise<string> {
  if (!kekReference || !PROVIDER_CREDENTIAL_REFERENCE.test(kekReference)) {
    throw new SealCommandError(
      'PROVIDER_CREDENTIAL_KEK_REF must be a <backend>:<locator> reference',
    );
  }
  if (reference === kekReference) {
    throw new SealCommandError('--reference must not be the key-encryption key reference');
  }
  for (const ref of [reference, kekReference]) {
    if (parseSecretReference(ref).backend !== secrets.backend) {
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
    return sealProviderCredential(decodeProviderCredentialKek(kekText), reference, secret);
  } catch (e) {
    throw new SealCommandError(
      e instanceof ProviderCredentialSealError ? e.message : 'the credential could not be sealed',
    );
  }
}

async function main(): Promise<void> {
  const { reference } = parseSealArguments(process.argv.slice(2));
  const backend = (process.env.SECRETS_BACKEND ?? 'env').trim().toLowerCase();
  if (backend !== 'env') {
    throw new SealCommandError('only the env secrets backend is implemented');
  }
  const secret = await readSecret(process.stdin);
  const envelope = await sealWithConfiguredKek(
    new EnvSecretsAdapter(),
    process.env.PROVIDER_CREDENTIAL_KEK_REF,
    reference,
    secret,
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
