import { ERROR_CODES } from '@acc/contracts';

import { AppException } from '../common/errors/app.exception';
import { CircuitAdmissions } from '../provider-adapters/circuit-admission';
import { SimulatorAdapter } from '../provider-adapters/simulator.adapter';
import { SmppAdapter } from '../provider-adapters/smpp/smpp.adapter';
import { DISABLED_SMPP_RUNTIME } from '../provider-adapters/smpp/smpp-runtime';
import { ProviderSubmissionExecutor } from '../provider-adapters/submission-executor';
import { RealSubmissionTimer } from '../provider-adapters/submission-timer';
import { ProviderRegistryService } from './provider-registry.service';
import type { ProviderRow } from './provider-views';

/**
 * R-2 (03-Dec-2026): with the generic SMPP adapter registered, a provider catalogued with the
 * `smpp` key is a known adapter, so the test-send gate must still refuse it: only the simulator
 * takes a behaviour, and test-send never reaches a real provider. An unknown key stays a 422
 * listing the registered keys.
 */
describe('test-send gate with the SMPP adapter registered (R-2)', () => {
  const timer = new RealSubmissionTimer();
  const executor = new ProviderSubmissionExecutor(timer, new CircuitAdmissions(timer), [
    new SimulatorAdapter(timer),
    new SmppAdapter({
      providers: DISABLED_SMPP_RUNTIME.providers,
      bindSecrets: DISABLED_SMPP_RUNTIME.bindSecrets,
      receiptKeys: () => Promise.reject(new Error('no receipt keys in this test')),
    }),
  ]);
  const gate = (adapterKey: string) => () =>
    ProviderRegistryService.prototype.assertSimulatorProvider.call(
      { executor } as unknown as ProviderRegistryService,
      { id: '01900000-0000-7000-8000-0000000000aa', adapterKey } as ProviderRow,
    );

  it('admits the simulator', () => {
    expect(gate('simulator')).not.toThrow();
  });

  it('refuses an smpp provider: a simulator behaviour can only be sent to a simulator provider', () => {
    let thrown: unknown;
    try {
      gate('smpp')();
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(AppException);
    expect((thrown as AppException).getStatus()).toBe(422);
    expect((thrown as AppException).code).toBe(ERROR_CODES.VALIDATION_FAILED);
    expect((thrown as AppException).message).toBe(
      'A simulator behaviour can only be sent to a simulator provider',
    );
  });

  it('an unregistered key is still refused, listing the registered keys', () => {
    let thrown: unknown;
    try {
      gate('acme_sms')();
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(AppException);
    expect((thrown as AppException).code).toBe(ERROR_CODES.PROVIDER_ADAPTER_UNKNOWN);
    expect((thrown as AppException).details).toEqual({ adapterKeys: ['simulator', 'smpp'] });
  });
});
