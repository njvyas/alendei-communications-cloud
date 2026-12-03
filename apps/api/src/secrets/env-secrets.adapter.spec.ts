import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { EnvFileSecretsAdapter } from './env-secrets.adapter';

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
