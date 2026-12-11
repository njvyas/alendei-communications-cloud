import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  EnvFileSecretsAdapter,
  KEK_FILE_NOFOLLOW_SUPPORTED,
  parseKekFile,
} from './env-secrets.adapter';

describe('EnvFileSecretsAdapter (SMPP-INT-03 symlink and mode hardening)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'acc-env-file-secrets-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const validValue = 'k-test:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

  it('accepts a regular mode-600 file and supports cache invalidation', async () => {
    const file = join(dir, 'kek-600.env');
    writeFileSync(file, `TEST_KEK="${validValue}"\n`, { mode: 0o600 });
    chmodSync(file, 0o600);

    const adapter = new EnvFileSecretsAdapter(file);
    adapter.verifyReadable();
    await expect(adapter.resolve('env:TEST_KEK')).resolves.toBe(validValue);

    const updatedValue = 'k-next:fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210';
    writeFileSync(file, `TEST_KEK=${updatedValue}\n`, { mode: 0o600 });
    chmodSync(file, 0o600);
    await expect(adapter.resolve('env:TEST_KEK')).resolves.toBe(validValue);

    adapter.invalidate('env:TEST_KEK');
    await expect(adapter.resolve('env:TEST_KEK')).resolves.toBe(updatedValue);
  });

  it('refuses a symlink even when its target is mode-600', async () => {
    const target = join(dir, 'kek-target.env');
    const link = join(dir, 'kek-symlink.env');
    writeFileSync(target, `TEST_KEK=${validValue}\n`, { mode: 0o600 });
    chmodSync(target, 0o600);
    symlinkSync(target, link);

    const adapter = new EnvFileSecretsAdapter(link);
    expect(() => adapter.verifyReadable()).toThrow(/regular non-symlink file/);
    await expect(adapter.resolve('env:TEST_KEK')).rejects.toThrow(/regular non-symlink file/);
  });

  it('refuses group-readable or world-readable file modes on POSIX hosts', async () => {
    for (const mode of [0o640, 0o644, 0o604] as const) {
      const file = join(dir, `kek-${mode.toString(8)}.env`);
      writeFileSync(file, `TEST_KEK=${validValue}\n`, { mode: 0o600 });
      chmodSync(file, mode);

      const adapter = new EnvFileSecretsAdapter(file);
      expect(() => adapter.verifyReadable()).toThrow(/disallow group and world access/);
      await expect(adapter.resolve('env:TEST_KEK')).rejects.toThrow(
        /disallow group and world access/,
      );
    }
  });
});

describe('P0-REV-04: descriptor-based, no-follow KEK file reading', () => {
  const dir = mkdtempSync(join(tmpdir(), 'acc-env-file-nofollow-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const value = 'k-test:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
  let n = 0;
  const file = (content: string, mode = 0o600) => {
    const path = join(dir, `kek-${(n += 1)}.env`);
    writeFileSync(path, content, { mode: 0o600 });
    chmodSync(path, mode);
    return path;
  };
  const refusal = (path: string) => {
    try {
      new EnvFileSecretsAdapter(path).verifyReadable();
    } catch (e) {
      return (e as Error).message;
    }
    return null;
  };

  it('uses O_NOFOLLOW on this platform (Linux and macOS define it; Windows does not)', () => {
    expect(KEK_FILE_NOFOLLOW_SUPPORTED).toBe(process.platform !== 'win32');
  });

  it('a symlink as the final component is refused at open, even to a valid mode-600 file', () => {
    const target = file(`TEST_KEK=${value}\n`);
    const link = join(dir, 'kek-link.env');
    symlinkSync(target, link);
    expect(refusal(link)).toBe('KEK secret file must be a regular non-symlink file');
  });

  it('a dangling symlink is refused the same way', () => {
    const link = join(dir, 'kek-dangling.env');
    symlinkSync(join(dir, 'does-not-exist.env'), link);
    expect(refusal(link)).toBe('KEK secret file must be a regular non-symlink file');
  });

  it('a directory, a missing path and a FIFO are refused without blocking', () => {
    const sub = join(dir, 'a-directory');
    mkdirSync(sub);
    expect(refusal(sub)).toBe('KEK secret file must be a regular non-symlink file');
    expect(refusal(join(dir, 'missing.env'))).toBe(
      'KEK secret file cannot be read as a regular file',
    );
    if (process.platform !== 'win32') {
      const fifo = join(dir, 'kek.fifo');
      execFileSync('mkfifo', [fifo]);
      // O_NONBLOCK: opening a FIFO with no writer returns at once; fstat then refuses it.
      expect(refusal(fifo)).toBe('KEK secret file must be a regular non-symlink file');
    }
  });

  it('a second hard link to the file is refused', () => {
    const path = file(`TEST_KEK=${value}\n`);
    linkSync(path, join(dir, 'kek-hardlink.env'));
    expect(refusal(path)).toBe('KEK secret file must have exactly one hard link');
  });

  it('permissions are checked on the opened descriptor: any group or world bit is refused', () => {
    if (process.platform === 'win32') return;
    for (const mode of [0o601, 0o610, 0o620, 0o640, 0o602, 0o644, 0o660, 0o666]) {
      expect(refusal(file(`TEST_KEK=${value}\n`, mode))).toBe(
        'KEK secret file permissions must disallow group and world access',
      );
    }
    expect(refusal(file(`TEST_KEK=${value}\n`, 0o400))).toBeNull();
    expect(refusal(file(`TEST_KEK=${value}\n`, 0o600))).toBeNull();
  });

  it('an oversized file is refused', () => {
    expect(refusal(file(`TEST_KEK=${'a'.repeat(64 * 1024)}\n`))).toBe(
      'KEK secret file must be at most 65536 bytes',
    );
  });

  it.each([
    ['a line without =', `TEST_KEK=${value}\nnot-an-assignment\n`, 'line 2 is malformed'],
    ['an empty name', `=${value}\n`, 'line 1 is malformed'],
    ['an invalid name', `1KEK=${value}\n`, 'line 1 is malformed'],
    ['an export prefix', `export TEST_KEK=${value}\n`, 'line 1 is malformed'],
    [
      'an unterminated quote',
      `TEST_KEK="${value}\n`,
      'line 1 has an unterminated or embedded quote',
    ],
    ['an embedded quote', `TEST_KEK="a"b"\n`, 'line 1 has an unterminated or embedded quote'],
    ['a stray quote', `TEST_KEK=ab'c\n`, 'line 1 has an unterminated or embedded quote'],
    [
      'a duplicate name',
      `TEST_KEK=${value}\n# rotated\nTEST_KEK=${value}x\n`,
      'line 3 repeats a name',
    ],
  ])('fails closed on %s, naming the line but never its content', (_name, content, expected) => {
    const message = refusal(file(content));
    expect(message).toContain(expected);
    expect(message).not.toContain(value);
  });

  it('a malformed file refuses every lookup, including names that parsed', async () => {
    const adapter = new EnvFileSecretsAdapter(file(`TEST_KEK=${value}\nbroken line\n`));
    await expect(adapter.resolve('env:TEST_KEK')).rejects.toThrow('line 2 is malformed');
  });

  it('parses comments, blank lines, CRLF and matching quotes', () => {
    expect([
      ...parseKekFile(`# kek\r\n\r\nA_KEK='${value}'\r\nB_KEK="${value}"\r\nC_KEK=${value}==\r\n`),
    ]).toEqual([
      ['A_KEK', value],
      ['B_KEK', value],
      ['C_KEK', `${value}==`],
    ]);
  });
});
