import { randomBytes } from 'node:crypto';
import { inspect } from 'node:util';

import {
  openStoredProviderCredential,
  ProviderCredentialError,
  sealStoredProviderCredential,
  storedProviderCredentialReference,
} from './provider-credential';
import { ProviderCredentialStore, type StoreSqlRunner } from './provider-credential-store';
import type { SecretsPort } from './secrets.port';

/**
 * SMPP P1 (migration 0071): database-stored envelopes, without a database. The database-backed
 * proofs (grants, RLS, the lookup function, AAD isolation across rows) are in
 * apps/api/test/smpp-p1-credential-store.int-spec.ts and packages/db/src/test.
 */
const CURR_REF = 'env:P1_UNIT_KEK_CURR';
const PREV_REF = 'env:P1_UNIT_KEK_PREV';
const CURR = randomBytes(32);
const PREV = randomBytes(32);
const kekPort: SecretsPort = {
  backend: 'env',
  resolve: async (reference: string) => {
    if (reference === CURR_REF) return `k-curr:${CURR.toString('hex')}`;
    if (reference === PREV_REF) return `k-prev:${PREV.toString('hex')}`;
    throw new Error('unknown reference');
  },
};
const PROVIDER = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b';
const OTHER = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5c';
/** The acting platform user (threat-model finding F-4: every write names one). */
const ACTOR = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a6d';

describe('storedProviderCredentialReference', () => {
  it('binds a lower-case provider UUID and a positive version', () => {
    expect(storedProviderCredentialReference(PROVIDER, 1)).toBe(`pg:provider/${PROVIDER}/v1`);
    expect(storedProviderCredentialReference(PROVIDER, 2_147_483_647)).toBe(
      `pg:provider/${PROVIDER}/v2147483647`,
    );
  });

  it.each([
    [PROVIDER.toUpperCase(), 1],
    ['not-a-uuid', 1],
    [`${PROVIDER}/v2`, 1],
    [PROVIDER, 0],
    [PROVIDER, -1],
    [PROVIDER, 1.5],
    [PROVIDER, 2_147_483_648],
    [PROVIDER, Number.NaN],
  ])('refuses %j version %j', (providerId, version) => {
    expect(() => storedProviderCredentialReference(providerId, version)).toThrow(
      expect.objectContaining({ code: 'invalid_reference' }),
    );
  });
});

describe('sealStoredProviderCredential / openStoredProviderCredential', () => {
  const value = 'Ab3$ x~9';

  it('round-trips under the current KEK and produces the stored envelope shape', async () => {
    const sealed = await sealStoredProviderCredential(
      kekPort,
      { currentRef: CURR_REF },
      PROVIDER,
      3,
      value,
    );
    expect(sealed.kekId).toBe('k-curr');
    expect(sealed.envelope).toMatch(
      /^accpc2\.k-curr\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{344}\.[A-Za-z0-9_-]{22}$/,
    );
    const opened = await openStoredProviderCredential(
      kekKeyless(),
      { currentRef: CURR_REF, kekSecrets: kekPort },
      PROVIDER,
      {
        version: 3,
        ...sealed,
      },
    );
    expect(opened.reveal()).toBe(value);
    expect(inspect(opened)).not.toContain(value);
  });

  it('seals a new version under the current KEK only, even while a previous KEK is configured', async () => {
    const sealed = await sealStoredProviderCredential(
      kekPort,
      { currentRef: CURR_REF, previousRef: PREV_REF },
      PROVIDER,
      1,
      value,
    );
    expect(sealed.kekId).toBe('k-curr');
  });

  it('fails authentication for another provider or another version', async () => {
    const sealed = await sealStoredProviderCredential(
      kekPort,
      { currentRef: CURR_REF },
      PROVIDER,
      1,
      value,
    );
    await expect(
      openStoredProviderCredential(kekPort, { currentRef: CURR_REF }, OTHER, {
        version: 1,
        ...sealed,
      }),
    ).rejects.toMatchObject({ code: 'unseal_failed' });
    await expect(
      openStoredProviderCredential(kekPort, { currentRef: CURR_REF }, PROVIDER, {
        version: 2,
        ...sealed,
      }),
    ).rejects.toMatchObject({ code: 'unseal_failed' });
  });

  it('opens under the previous KEK during rotation, and not after it is withdrawn', async () => {
    const sealed = await sealStoredProviderCredential(
      kekPort,
      { currentRef: PREV_REF },
      PROVIDER,
      1,
      value,
    );
    const row = { version: 1, ...sealed };
    const opened = await openStoredProviderCredential(
      kekPort,
      { currentRef: CURR_REF, previousRef: PREV_REF },
      PROVIDER,
      row,
    );
    expect(opened.reveal()).toBe(value);
    await expect(
      openStoredProviderCredential(kekPort, { currentRef: CURR_REF }, PROVIDER, row),
    ).rejects.toMatchObject({ code: 'unseal_failed' });
  });

  it.each(['', '123456789', 'tab\tin', 'naïve', '\u0000abc'])(
    'refuses the bind value %j with a message that never carries it',
    async (bad) => {
      const failure = await sealStoredProviderCredential(
        kekPort,
        { currentRef: CURR_REF },
        PROVIDER,
        1,
        bad,
      ).catch((e: unknown) => e);
      expect(failure).toBeInstanceOf(ProviderCredentialError);
      expect(failure).toMatchObject({ code: 'value_invalid' });
      if (bad) expect((failure as Error).message).not.toContain(bad);
    },
  );

  it('refuses a row whose kek_id does not name the envelope key (DBSEC-6)', async () => {
    const sealed = await sealStoredProviderCredential(
      kekPort,
      { currentRef: CURR_REF },
      PROVIDER,
      1,
      value,
    );
    await expect(
      openStoredProviderCredential(kekPort, { currentRef: CURR_REF }, PROVIDER, {
        version: 1,
        kekId: 'k-prev',
        envelope: sealed.envelope,
      }),
    ).rejects.toMatchObject({ code: 'unseal_failed' });
  });

  it('refuses an empty envelope and a previous KEK equal to the current one', async () => {
    await expect(
      openStoredProviderCredential(kekPort, { currentRef: CURR_REF }, PROVIDER, {
        version: 1,
        kekId: 'k-curr',
        envelope: '',
      }),
    ).rejects.toMatchObject({ code: 'empty_value' });
    await expect(
      sealStoredProviderCredential(
        kekPort,
        { currentRef: CURR_REF, previousRef: CURR_REF },
        PROVIDER,
        1,
        value,
      ),
    ).rejects.toMatchObject({ code: 'invalid_reference' });
  });
});

/** The KEK port in its own trust plane: the credential port passed in is never asked. */
function kekKeyless(): SecretsPort {
  return {
    backend: 'env',
    resolve: async () => {
      throw new Error('the credential port must not be used for KEKs here');
    },
  };
}

describe('ProviderCredentialStore error mapping (no database)', () => {
  const store = new ProviderCredentialStore(kekKeyless(), {
    currentRef: CURR_REF,
    kekSecrets: kekPort,
  });

  /** A runner that answers the version query and the retire, then fails the INSERT with `error`. */
  function failingRunner(
    error: unknown,
  ): StoreSqlRunner & { texts: string[]; values: unknown[][] } {
    const texts: string[] = [];
    const values: unknown[][] = [];
    return {
      texts,
      values,
      query: (async (text: string, params?: unknown[]) => {
        texts.push(text);
        values.push(params ?? []);
        if (text.includes('max(version)')) return { rows: [{ next: 1 }] };
        if (!text.startsWith('INSERT')) return { rows: [] };
        throw error;
      }) as unknown as StoreSqlRunner['query'],
    };
  }

  const pgError = (code: string, constraint: string, message: string) =>
    Object.assign(new Error(message), { code, constraint });

  it.each([
    ['duplicate version', pgError('23505', 'provider_credentials_provider_version_key', 'dup')],
    ['second active row', pgError('23505', 'provider_credentials_one_active_key', 'dup')],
    ['version not advancing', pgError('23514', 'provider_credentials_version_advances', 'chk')],
  ])('maps a %s to version_conflict', async (_case, error) => {
    await expect(store.rotate(failingRunner(error), PROVIDER, 'abc', ACTOR)).rejects.toMatchObject({
      code: 'version_conflict',
    });
  });

  it('maps any other database refusal to write_refused without passing the driver error on', async () => {
    const leaky = pgError(
      '42501',
      'whatever',
      'new row violates policy; values (accpc2.k-curr.SECRET)',
    );
    const failure = await store
      .rotate(failingRunner(leaky), PROVIDER, 'abc', ACTOR)
      .catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(ProviderCredentialError);
    expect(failure).toMatchObject({ code: 'write_refused' });
    expect((failure as Error).message).not.toMatch(/accpc2|SECRET|abc/);
    expect((failure as Error & { cause?: unknown }).cause).toBeUndefined();
  });

  it('never sends the plaintext value to the database', async () => {
    const value = 'Pl41nTx!';
    const runner = failingRunner(pgError('42501', 'x', 'refused'));
    await store.rotate(runner, PROVIDER, value, ACTOR).catch(() => undefined);
    const sent = JSON.stringify([runner.texts, runner.values]);
    expect(sent).not.toContain(value);
    expect(sent).toContain('accpc2.k-curr.');
  });

  it('rotate runs retire + insert under one savepoint, rolled back on failure (DBSEC-2)', async () => {
    const runner = failingRunner(pgError('42501', 'x', 'refused'));
    await store.rotate(runner, PROVIDER, 'abc', ACTOR).catch(() => undefined);
    expect(runner.texts[0]).toBe('SAVEPOINT acc_provider_credential_rotate');
    expect(runner.texts.at(-1)).toBe('ROLLBACK TO SAVEPOINT acc_provider_credential_rotate');
    expect(runner.texts.some((t) => t.startsWith('RELEASE'))).toBe(false);
  });

  it('rotate releases the savepoint on success', async () => {
    const texts: string[] = [];
    const runner: StoreSqlRunner = {
      query: (async (text: string) => {
        texts.push(text);
        if (text.includes('max(version)')) return { rows: [{ next: 1 }] };
        if (text.startsWith('INSERT')) {
          return { rows: [{ version: 1, kek_id: 'k-curr', created_at: new Date(0) }] };
        }
        return { rows: [] };
      }) as unknown as StoreSqlRunner['query'],
    };
    await expect(store.rotate(runner, PROVIDER, 'abc', ACTOR)).resolves.toMatchObject({
      configured: true,
      version: 1,
    });
    expect(texts[0]).toBe('SAVEPOINT acc_provider_credential_rotate');
    expect(texts.at(-1)).toBe('RELEASE SAVEPOINT acc_provider_credential_rotate');
  });

  it('rotate outside a transaction block (the savepoint is refused) is write_refused; nothing else runs', async () => {
    const texts: string[] = [];
    const runner: StoreSqlRunner = {
      query: (async (text: string) => {
        texts.push(text);
        throw pgError('25P01', '', 'SAVEPOINT can only be used in transaction blocks');
      }) as unknown as StoreSqlRunner['query'],
    };
    await expect(store.rotate(runner, PROVIDER, 'abc', ACTOR)).rejects.toMatchObject({
      code: 'write_refused',
    });
    expect(texts).toEqual(['SAVEPOINT acc_provider_credential_rotate']);
  });

  it('refuses a malformed provider id and an invalid value before any SQL (DBSEC-6)', async () => {
    const texts: string[] = [];
    const runner: StoreSqlRunner = {
      query: (async (text: string) => {
        texts.push(text);
        return { rows: [] };
      }) as unknown as StoreSqlRunner['query'],
    };
    for (const bad of [PROVIDER.toUpperCase(), 'not-a-uuid', '']) {
      await expect(store.rotate(runner, bad, 'abc', ACTOR)).rejects.toMatchObject({
        code: 'invalid_reference',
      });
      await expect(store.openForBind(runner, bad)).rejects.toMatchObject({
        code: 'invalid_reference',
      });
      await expect(store.status(runner, bad)).rejects.toMatchObject({ code: 'invalid_reference' });
      await expect(store.revoke(runner, bad)).rejects.toMatchObject({ code: 'invalid_reference' });
    }
    await expect(store.rotate(runner, PROVIDER, '123456789', ACTOR)).rejects.toMatchObject({
      code: 'value_invalid',
    });
    expect(texts).toEqual([]);
  });

  it('refuses a missing or malformed actor before any SQL (F-4)', async () => {
    const texts: string[] = [];
    const runner: StoreSqlRunner = {
      query: (async (text: string) => {
        texts.push(text);
        return { rows: [] };
      }) as unknown as StoreSqlRunner['query'],
    };
    for (const bad of [null, undefined, '', 'not-a-uuid', ACTOR.toUpperCase(), ` ${ACTOR}`, 42]) {
      await expect(
        store.rotate(runner, PROVIDER, 'abc', bad as unknown as string),
      ).rejects.toMatchObject({ code: 'actor_required' });
    }
    expect(texts).toEqual([]);
  });

  it('takes the provider child lock SHARED before its first row lock, and attributes the insert to the actor (F-2, F-4)', async () => {
    const calls: Array<{ text: string; values?: unknown[] }> = [];
    const runner: StoreSqlRunner = {
      query: (async (text: string, values?: unknown[]) => {
        calls.push({ text, values });
        if (text.includes('max(version)')) return { rows: [{ next: 1 }] };
        if (text.startsWith('INSERT')) {
          return { rows: [{ version: 1, kek_id: 'k-curr', created_at: new Date(0) }] };
        }
        return { rows: [] };
      }) as unknown as StoreSqlRunner['query'],
    };
    await store.rotate(runner, PROVIDER, 'abc', ACTOR);
    expect(calls[0]!.text).toBe('SAVEPOINT acc_provider_credential_rotate');
    expect(calls[1]).toEqual({
      text: 'SELECT pg_advisory_xact_lock_shared($1::int4, hashtext($2::text))',
      values: [482_019_312, PROVIDER],
    });
    const retire = calls.findIndex((c) => c.text.trimStart().startsWith('UPDATE'));
    const insert = calls.findIndex((c) => c.text.trimStart().startsWith('INSERT'));
    expect(retire).toBeGreaterThan(1);
    expect(insert).toBeGreaterThan(retire);
    expect(calls[insert]!.values?.[4]).toBe(ACTOR);
  });

  it('openForBind returns null when the lookup returns no row, and never queries the table', async () => {
    const texts: string[] = [];
    const runner: StoreSqlRunner = {
      query: (async (text: string) => {
        texts.push(text);
        return { rows: [] };
      }) as unknown as StoreSqlRunner['query'],
    };
    expect(await store.openForBind(runner, PROVIDER)).toBeNull();
    expect(texts).toEqual([
      'SELECT version, kek_id, envelope FROM app_smpp_bind_credential($1::uuid)',
    ]);
  });
});
