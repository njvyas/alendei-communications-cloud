import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Global, Injectable, Module, type OnModuleDestroy } from '@nestjs/common';
import { Test } from '@nestjs/testing';

import { AppConfigService } from '../config/app-config.service';
import { ProviderAdaptersModule } from '../provider-adapters/provider-adapters.module';
import { SmppAdapter } from '../provider-adapters/smpp/smpp.adapter';
import { SmppLifecycle } from '../provider-adapters/smpp/smpp-runtime';
import { FakeSmsc } from '../provider-adapters/smpp/test/fake-smsc';
import { ProviderSubmissionExecutor } from '../provider-adapters/submission-executor';
import { sealProviderCredential } from '../secrets/provider-credential-seal';
import { SECRETS_PORT, type SecretsPort } from '../secrets/secrets.port';
import { SIMULATOR_WEBHOOK_KEY_SOURCE } from '../webhooks/simulator-webhook-key';
import { SmppRuntimeModule } from './smpp-runtime.module';

/**
 * R-2 / R-8 independent review (R2-F2, 03-Dec-2026): the real Nest wiring of
 * `SmppRuntimeModule` + `ProviderAdaptersModule` + `SmppLifecycle`, against the in-repository
 * fake SMSC on loopback. Nothing leaves the machine; secrets and keys are generated per run.
 *
 *  - Disabled (the default): boots, starts no session, opens no connection.
 *  - Enabled on a worker instance: one session bound at bootstrap; at `app.close()` the
 *    dispatch worker's drain (`onModuleDestroy`, stood in for here) runs BEFORE SMPP unbinds
 *    (`onApplicationShutdown`): Nest runs every onModuleDestroy before any
 *    onApplicationShutdown, so no in-flight submission loses its session mid-cycle.
 *  - No adapter is reachable from the container (ADR-015 R-13).
 */
const PROVIDER = '0193f2a0-7c1e-7000-8000-0000000000d1';
const BIND_REF = 'env:ACC_SMPP_DI_TEST_BIND';
const KEK_REF = 'env:ACC_SMPP_DI_TEST_KEK';

async function until(check: () => boolean, ms: number, what: string): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

function boot(options: {
  enabled: boolean;
  workerEnabled: boolean;
  profileFile?: string;
  secrets?: Record<string, string>;
  order?: string[];
  unbindsAtDrain?: () => number;
}) {
  const values = options.secrets ?? {};
  const secrets: SecretsPort = {
    backend: 'env',
    resolve: async (reference) => {
      if (!(reference in values)) throw new Error('unknown reference');
      return values[reference]!;
    },
  };
  const config = {
    smpp: {
      adapterEnabled: options.enabled,
      profileFile: options.profileFile,
      credentialKekRef: options.enabled ? KEK_REF : undefined,
    },
    dispatch: { workerEnabled: options.workerEnabled, pollIntervalMs: 1000, batchSize: 10 },
    realProviderPermittedRecipients: [],
  };

  /** Stands in for DispatchWorker's shutdown hook (it drains in onModuleDestroy). */
  @Injectable()
  class WorkerDrainProbe implements OnModuleDestroy {
    onModuleDestroy(): void {
      options.order?.push(`worker drained (unbinds so far: ${options.unbindsAtDrain?.() ?? 0})`);
    }
  }

  @Global()
  @Module({
    providers: [
      { provide: AppConfigService, useValue: config },
      { provide: SECRETS_PORT, useValue: secrets },
      { provide: SIMULATOR_WEBHOOK_KEY_SOURCE, useValue: () => null },
      WorkerDrainProbe,
    ],
    exports: [AppConfigService, SECRETS_PORT, SIMULATOR_WEBHOOK_KEY_SOURCE],
  })
  class StubPlaneModule {}

  return Test.createTestingModule({
    imports: [StubPlaneModule, SmppRuntimeModule, ProviderAdaptersModule],
  }).compile();
}

describe('SMPP runtime wiring through Nest DI (R-2, R-8; review R2-F2)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'acc-smpp-di-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('disabled (the default): boots, registers the adapter, starts nothing, exposes no adapter', async () => {
    const moduleRef = await boot({ enabled: false, workerEnabled: true });
    const app = moduleRef.createNestApplication();
    await app.init();
    const executor = app.get(ProviderSubmissionExecutor);
    expect(executor.adapterKeys()).toEqual(['simulator', 'smpp']);
    expect(() => app.get(SmppAdapter)).toThrow();
    await app.close();
  });

  it('enabled on a worker: binds at bootstrap; at close the worker drains before SMPP unbinds', async () => {
    const bindSecret = randomBytes(4).toString('hex');
    const kek = randomBytes(32);
    const fake = await FakeSmsc.start({ systemId: 'acctest', bindSecret });
    const profileFile = join(dir, 'smpp.json');
    writeFileSync(
      profileFile,
      JSON.stringify({
        version: 1,
        providers: [
          {
            providerId: PROVIDER,
            smpp: {
              host: '127.0.0.1',
              port: fake.port,
              transport: 'tcp',
              systemId: 'acctest',
              credentialRef: BIND_REF,
              dlt: { entityIdTag: 0x1400, templateIdTag: 0x1401, valueFormat: 'octet' },
            },
          },
        ],
      }),
    );
    const order: string[] = [];
    try {
      const moduleRef = await boot({
        enabled: true,
        workerEnabled: true,
        profileFile,
        secrets: {
          [BIND_REF]: sealProviderCredential(kek, BIND_REF, bindSecret),
          [KEK_REF]: kek.toString('base64'),
        },
        order,
        unbindsAtDrain: () => fake.unbinds.length,
      });
      const app = moduleRef.createNestApplication();
      await app.init();
      await until(() => fake.binds.length === 1, 5_000, 'bind at bootstrap');
      expect(fake.connections).toBe(1);
      expect(() => app.get(SmppAdapter)).toThrow();
      expect(app.get(SmppLifecycle)).toBeInstanceOf(SmppLifecycle);
      await app.close();
      expect(order).toEqual(['worker drained (unbinds so far: 0)']);
      expect(fake.unbinds).toHaveLength(1);
    } finally {
      await fake.stop();
    }
  });

  it('enabled on a non-worker instance: no session is started', async () => {
    const fake = await FakeSmsc.start({ systemId: 'acctest', bindSecret: 'unused0' });
    const profileFile = join(dir, 'smpp-nonworker.json');
    writeFileSync(
      profileFile,
      JSON.stringify({
        version: 1,
        providers: [
          {
            providerId: PROVIDER,
            smpp: {
              host: '127.0.0.1',
              port: fake.port,
              transport: 'tcp',
              systemId: 'acctest',
              credentialRef: BIND_REF,
              dlt: { entityIdTag: 0x1400, templateIdTag: 0x1401, valueFormat: 'octet' },
            },
          },
        ],
      }),
    );
    try {
      const moduleRef = await boot({ enabled: true, workerEnabled: false, profileFile });
      const app = moduleRef.createNestApplication();
      await app.init();
      await new Promise((r) => setTimeout(r, 100));
      expect(fake.connections).toBe(0);
      await app.close();
    } finally {
      await fake.stop();
    }
  });
});
