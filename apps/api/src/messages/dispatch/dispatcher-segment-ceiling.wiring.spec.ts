import { MODULE_METADATA } from '@nestjs/common/constants';
import { Test } from '@nestjs/testing';
import type { FactoryProvider, Provider } from '@nestjs/common';
import { AppConfigService } from '../../config/app-config.service';
import { DISPATCH_POOL } from '../../database/database.tokens';
import { ProviderSubmissionExecutor } from '../../provider-adapters/submission-executor';
import { ProviderStateStore } from '../../providers/provider-state.store';
import { MessagesModule } from '../messages.module';
import { DispatcherService } from './dispatcher.service';
import { SMS_SEGMENT_CEILING } from './submission-mapping';

/**
 * Gemini review F-1 (01-Dec-2026): the dispatcher's SMS segment ceiling has no permissive
 * fallback. These tests resolve `DispatcherService` through Nest dependency injection with the
 * `SMS_SEGMENT_CEILING` provider taken from `MessagesModule` itself (the production wiring),
 * not a copy of it: a missing binding or an invalid configured value fails module compilation,
 * which is application startup.
 */

/** The `SMS_SEGMENT_CEILING` provider exactly as `MessagesModule` declares it. */
function productionCeilingProvider(): FactoryProvider {
  const providers = Reflect.getMetadata(MODULE_METADATA.PROVIDERS, MessagesModule) as Provider[];
  const found = providers.filter(
    (p): p is FactoryProvider =>
      typeof p === 'object' && 'provide' in p && p.provide === SMS_SEGMENT_CEILING,
  );
  expect(found).toHaveLength(1);
  expect(providers).toContain(DispatcherService);
  return found[0]!;
}

/** Collaborators the constructor stores but never calls during construction. */
const collaborators: Provider[] = [
  { provide: DISPATCH_POOL, useValue: {} },
  { provide: ProviderStateStore, useValue: {} },
  { provide: ProviderSubmissionExecutor, useValue: {} },
];

async function compile(providers: Provider[]) {
  return Test.createTestingModule({
    providers: [DispatcherService, ...collaborators, ...providers],
  }).compile();
}

const configWith = (maxSegments: unknown): Provider => ({
  provide: AppConfigService,
  useValue: { sms: { maxSegments } },
});

const ceilingOf = (service: DispatcherService) =>
  (service as unknown as { smsMaxSegments: number }).smsMaxSegments;

describe('DispatcherService SMS segment ceiling wiring (Gemini F-1: fail closed, no fallback)', () => {
  it('production wiring: the MessagesModule factory injects config.sms.maxSegments (1 for the pilot)', async () => {
    const moduleRef = await compile([productionCeilingProvider(), configWith(1)]);
    expect(moduleRef.get(SMS_SEGMENT_CEILING)).toBe(1);
    expect(ceilingOf(moduleRef.get(DispatcherService))).toBe(1);
    await moduleRef.close();
  });

  it('production wiring: a configured 10 is injected unchanged', async () => {
    const moduleRef = await compile([productionCeilingProvider(), configWith(10)]);
    expect(ceilingOf(moduleRef.get(DispatcherService))).toBe(10);
    await moduleRef.close();
  });

  it('an unbound SMS_SEGMENT_CEILING fails startup (dependency resolution), never defaulting to 10', async () => {
    await expect(compile([])).rejects.toThrow(
      /can't resolve dependencies of the DispatcherService/i,
    );
  });

  it.each([
    ['missing (undefined)', undefined],
    ['null', null],
    ['0', 0],
    ['11', 11],
    ['non-integer 1.5', 1.5],
    ['NaN', Number.NaN],
    ['the string "1"', '1'],
  ])('a configured ceiling that is %s fails startup', async (_label, value) => {
    await expect(compile([productionCeilingProvider(), configWith(value)])).rejects.toThrow(
      'DispatcherService: the SMS segment ceiling must be an integer from 1 to 10',
    );
  });
});
