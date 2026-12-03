import { SmppLifecycle, smppReceiptEvidence, smppSessionLog } from './smpp-runtime';

/** R-8 lifecycle and R-3(b) evidence sinks (03-Dec-2026). */
describe('SmppLifecycle (R-8)', () => {
  it('starts sessions at bootstrap only when told to, and closes them at shutdown', async () => {
    const warm = jest.fn(() => 1);
    const close = jest.fn(async () => undefined);
    const on = new SmppLifecycle();
    on.attach(warm, close, true);
    on.onApplicationBootstrap();
    expect(warm).toHaveBeenCalledTimes(1);
    await on.onApplicationShutdown();
    expect(close).toHaveBeenCalledTimes(1);

    const off = new SmppLifecycle();
    const warmOff = jest.fn(() => 0);
    off.attach(warmOff, close, false);
    off.onApplicationBootstrap();
    expect(warmOff).not.toHaveBeenCalled();
  });

  it('is attached once; unattached it does nothing', async () => {
    const lifecycle = new SmppLifecycle();
    lifecycle.onApplicationBootstrap();
    await expect(lifecycle.onApplicationShutdown()).resolves.toBeUndefined();
    lifecycle.attach(
      () => 0,
      async () => undefined,
      false,
    );
    expect(() =>
      lifecycle.attach(
        () => 0,
        async () => undefined,
        true,
      ),
    ).toThrow('already attached');
  });

  it('exposes no adapter: only the lifecycle hooks and attach', () => {
    const names = Object.getOwnPropertyNames(SmppLifecycle.prototype).sort();
    expect(names).toEqual([
      'attach',
      'constructor',
      'onApplicationBootstrap',
      'onApplicationShutdown',
    ]);
  });
});

describe('smppReceiptEvidence (R-3(b)): informational, correlatable, nothing personal', () => {
  it('logs a parsed receipt with its provider message id and status, marked informational only', () => {
    const logger = { log: jest.fn() };
    smppReceiptEvidence(logger)({
      session: 'p-1',
      trust: 'informational_only',
      outcome: 'parsed',
      receipt: {
        trust: 'informational_only',
        providerMessageId: 'abc123',
        stat: 'DELIVRD',
        observedKind: 'delivered',
        errorCode: '000',
        submitted: 1,
        delivered: 1,
        submitDate: '2026-12-04T05:00:00.000Z',
        doneDate: '2026-12-04T05:00:05.000Z',
      },
    });
    expect(logger.log).toHaveBeenCalledWith({
      msg: 'smpp informational receipt',
      evidence: 'smpp_receipt_informational',
      trust: 'informational_only',
      providerId: 'p-1',
      outcome: 'parsed',
      providerMessageId: 'abc123',
      stat: 'DELIVRD',
      observedKind: 'delivered',
      errorCode: '000',
      submitted: 1,
      delivered: 1,
      submitDate: '2026-12-04T05:00:00.000Z',
      doneDate: '2026-12-04T05:00:05.000Z',
    });
  });

  it('logs a refused receipt by reason only', () => {
    const logger = { log: jest.fn() };
    smppReceiptEvidence(logger)({
      session: 'p-1',
      trust: 'informational_only',
      outcome: 'refused',
      reason: 'not_a_receipt',
    });
    expect(logger.log).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: 'refused', reason: 'not_a_receipt' }),
    );
    expect(Object.keys(logger.log.mock.calls[0][0])).not.toContain('providerMessageId');
  });
});

describe('smppSessionLog', () => {
  it('routes lifecycle events to log and faults to warn, keeping codes only', () => {
    const logger = { log: jest.fn(), warn: jest.fn() };
    const sink = smppSessionLog(logger);
    sink({ event: 'bound', session: 'p-1' });
    sink({ event: 'bind_refused', session: 'p-1', commandStatus: '0x0000000e' });
    expect(logger.log).toHaveBeenCalledWith({
      msg: 'smpp session bound',
      event: 'bound',
      session: 'p-1',
      providerId: 'p-1',
    });
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'bind_refused', commandStatus: '0x0000000e' }),
    );
  });
});
