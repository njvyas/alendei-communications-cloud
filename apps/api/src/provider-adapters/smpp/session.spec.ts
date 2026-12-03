import { SMPP_PROFILE_LIMITS } from './profile';
import type { SmppProfile } from './profile';
import { SMPP_MIN_SUBMIT_RESPONSE_MS, SmppSession, type SmppSessionEvent } from './session';
import type {
  SmppConnection,
  SmppConnectionHandlers,
  SmppConnector,
  SmppRequestOutcome,
} from './smpp-transport';
import type { SmppSubmitSm } from './submit-plan';

/** W1-6: window, rate limit and no-resend rules, with a scripted connector (no sockets). */
const PROFILE: SmppProfile = {
  host: '127.0.0.1',
  port: 2775,
  transport: 'tcp',
  bindMode: 'transceiver',
  systemId: 'acctest',
  credentialRef: 'env:SMPP_TEST_BIND_REF',
  systemType: '',
  windowSize: 2,
  enquireLinkIntervalSeconds: 60,
  responseTimeoutMs: 1_000,
  reconnect: { initialDelayMs: 10, maxDelayMs: 100 },
  throughputPerSecond: 100,
  sourceAddress: { ton: 5, npi: 0 },
  destinationAddress: { ton: 1, npi: 1 },
  concatenation: 'udh',
  registeredDelivery: 1,
  dlt: { entityIdTag: 0x1400, templateIdTag: 0x1401, valueFormat: 'octet' },
  receiptMessageIdFormat: 'as_is',
  commandStatusOverrides: {},
};
const PART = {} as SmppSubmitSm;

class ScriptedConnection implements SmppConnection {
  closed = false;
  readonly submits: Array<(o: SmppRequestOutcome) => void> = [];
  binds = 0;
  constructor(readonly handlers: SmppConnectionHandlers) {}
  async bind(): Promise<SmppRequestOutcome> {
    this.binds += 1;
    return { kind: 'response', commandStatus: 0 };
  }
  submitSm(): Promise<SmppRequestOutcome> {
    return new Promise((resolve) => this.submits.push(resolve));
  }
  async enquireLink(): Promise<SmppRequestOutcome> {
    return { kind: 'response', commandStatus: 0 };
  }
  async unbind(): Promise<void> {
    this.destroy();
  }
  destroy(): void {
    if (this.closed) return;
    this.closed = true;
    for (const s of this.submits.splice(0)) s({ kind: 'unknown', reason: 'session_closed' });
    this.handlers.onClose();
  }
}

function setup(profile: Partial<SmppProfile> = {}) {
  const connections: ScriptedConnection[] = [];
  const connector: SmppConnector = {
    connect: async (_t, handlers) => {
      const c = new ScriptedConnection(handlers);
      connections.push(c);
      return c;
    },
  };
  const logs: SmppSessionEvent[] = [];
  const session = new SmppSession({
    label: 'p1',
    profile: { ...PROFILE, ...profile },
    credential: async () => ({ reveal: () => 'abcd1234' }),
    invalidateCredential: () => undefined,
    connector,
    log: (e) => logs.push(e),
  });
  return { session, connections, logs };
}

const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));

describe('SmppSession (scripted connector)', () => {
  it('keeps at most windowSize submissions in flight', async () => {
    const { session, connections } = setup({ windowSize: 2 });
    session.start();
    await tick(20);
    const deadline = performance.now() + 2_000;
    const results = [0, 1, 2].map(() => session.submit(PART, deadline));
    await tick(20);
    expect(connections[0]!.submits).toHaveLength(2);
    expect(session.inFlight).toBe(2);
    connections[0]!.submits[0]!({ kind: 'response', commandStatus: 0, messageId: 'a' });
    await tick(20);
    expect(connections[0]!.submits).toHaveLength(3);
    for (const s of connections[0]!.submits.slice(1))
      s({ kind: 'response', commandStatus: 0, messageId: 'b' });
    await expect(Promise.all(results)).resolves.toHaveLength(3);
    await session.close();
  });

  it('rate-limits to throughputPerSecond', async () => {
    const { session, connections } = setup({ throughputPerSecond: 2, windowSize: 10 });
    session.start();
    await tick(20);
    const started = performance.now();
    const deadline = started + 3_000;
    const results = [0, 1, 2].map(() => session.submit(PART, deadline));
    await tick(50);
    expect(connections[0]!.submits).toHaveLength(2); // the bucket holds 2
    await tick(600);
    expect(connections[0]!.submits).toHaveLength(3); // one token per 500 ms
    for (const s of connections[0]!.submits)
      s({ kind: 'response', commandStatus: 0, messageId: 'x' });
    await Promise.all(results);
    await session.close();
  });

  it('reports a dropped connection as unknown, never resends, and is not_sent once the deadline passes unbound', async () => {
    const { session, connections } = setup();
    session.start();
    await tick(20);
    const pending = session.submit(PART, performance.now() + 2_000);
    await tick(10);
    connections[0]!.destroy();
    await expect(pending).resolves.toEqual({ kind: 'unknown', reason: 'session_closed' });
    await tick(60); // reconnected
    expect(connections).toHaveLength(2);
    expect(connections[1]!.submits).toHaveLength(0); // nothing resent
    await session.close();
    await expect(session.submit(PART, performance.now() + 100)).resolves.toEqual({
      kind: 'not_sent',
      reason: 'closed',
    });
  });

  it('does not submit after the deadline and honours an abort signal', async () => {
    const { session, connections } = setup();
    session.start();
    await tick(20);
    await expect(session.submit(PART, performance.now() - 1)).resolves.toEqual({
      kind: 'not_sent',
      reason: 'deadline',
    });
    const ac = new AbortController();
    ac.abort();
    await expect(session.submit(PART, performance.now() + 1_000, ac.signal)).resolves.toEqual({
      kind: 'not_sent',
      reason: 'aborted',
    });
    expect(connections[0]!.submits).toHaveLength(0);
    await session.close();
  });

  // R-8 (03-Dec-2026): a part is never written so late that its response cannot arrive.
  it('never writes a part within SMPP_MIN_SUBMIT_RESPONSE_MS of the deadline: not_sent, nothing written', async () => {
    const { session, connections } = setup();
    session.start();
    await tick(20);
    expect(session.state).toBe('bound');
    const deadline = performance.now() + SMPP_MIN_SUBMIT_RESPONSE_MS - 50;
    await expect(session.submit(PART, deadline)).resolves.toEqual({
      kind: 'not_sent',
      reason: 'deadline',
    });
    expect(connections[0]!.submits).toHaveLength(0);
    await session.close();
  });

  it('waits for a window slot only until the last moment to write, then gives up not_sent', async () => {
    const { session, connections } = setup({ windowSize: 1 });
    session.start();
    await tick(20);
    const first = session.submit(PART, performance.now() + 5_000);
    await tick(10);
    expect(connections[0]!.submits).toHaveLength(1);
    const started = performance.now();
    const second = await session.submit(PART, started + SMPP_MIN_SUBMIT_RESPONSE_MS + 150);
    const waited = performance.now() - started;
    expect(second).toEqual({ kind: 'not_sent', reason: 'deadline' });
    expect(waited).toBeGreaterThanOrEqual(100);
    expect(waited).toBeLessThan(150 + SMPP_MIN_SUBMIT_RESPONSE_MS);
    expect(connections[0]!.submits).toHaveLength(1); // the second part was never written
    connections[0]!.submits[0]!({ kind: 'response', commandStatus: 0, messageId: 'a' });
    await first;
    await session.close();
  });

  it("awaits a written part's response for at least SMPP_MIN_SUBMIT_RESPONSE_MS (never less)", async () => {
    const budgets: number[] = [];
    const { session, connections } = setup({ responseTimeoutMs: 1_000 });
    session.start();
    await tick(20);
    const c: SmppConnection = connections[0]!;
    const original = c.submitSm.bind(c);
    c.submitSm = (part: SmppSubmitSm, budget: number) => {
      budgets.push(budget);
      return original(part, budget);
    };
    const pending = session.submit(PART, performance.now() + SMPP_MIN_SUBMIT_RESPONSE_MS + 100);
    await tick(5);
    connections[0]!.submits[0]!({ kind: 'response', commandStatus: 0, messageId: 'z' });
    await pending;
    expect(budgets).toHaveLength(1);
    expect(budgets[0]!).toBeGreaterThanOrEqual(SMPP_MIN_SUBMIT_RESPONSE_MS);
    await session.close();
  });

  it('every valid profile response timeout is at least SMPP_MIN_SUBMIT_RESPONSE_MS (review R8-F2 invariant)', () => {
    expect(SMPP_PROFILE_LIMITS.responseTimeoutMs[0]).toBeGreaterThanOrEqual(
      SMPP_MIN_SUBMIT_RESPONSE_MS,
    );
  });

  it('a non-finite deadline fails closed: not_sent, nothing written (R8-F1)', async () => {
    const { session, connections } = setup();
    session.start();
    await tick(20);
    for (const deadline of [Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(await session.submit(PART, deadline)).toEqual({
        kind: 'not_sent',
        reason: 'deadline',
      });
    }
    expect(connections[0]!.submits).toHaveLength(0);
    await session.close();
  });

  it('wraps concatenation references at 256 (udh) and 65536 (sar)', () => {
    const udh = setup({ concatenation: 'udh' }).session;
    const refs = Array.from({ length: 258 }, () => udh.nextReference());
    expect(refs.slice(254)).toEqual([254, 255, 0, 1]);
    const sar = setup({ concatenation: 'sar' }).session;
    for (let i = 0; i < 65_535; i += 1) sar.nextReference();
    expect([sar.nextReference(), sar.nextReference()]).toEqual([65_535, 0]);
  });

  it('close() during an in-flight bind stays closed: no state overwrite, no reconnect, close() resolves', async () => {
    // Regression (stability run 27-Nov-2026): a bind response arriving after close() used to set
    // the state back to bound and start a reconnect loop, so close() never resolved.
    let releaseBind!: () => void;
    const connections: ScriptedConnection[] = [];
    const connector: SmppConnector = {
      connect: async (_t, handlers) => {
        const c = new ScriptedConnection(handlers);
        c.bind = () =>
          new Promise<SmppRequestOutcome>((resolve) => {
            c.binds += 1;
            releaseBind = () => resolve({ kind: 'response', commandStatus: 0 });
          });
        // unbind does not close the connection at once, as a real peer answers first.
        c.unbind = async () => undefined;
        connections.push(c);
        return c;
      },
    };
    const session = new SmppSession({
      label: 'p1',
      profile: PROFILE,
      credential: async () => ({ reveal: () => 'abcd1234' }),
      invalidateCredential: () => undefined,
      connector,
    });
    session.start();
    await tick(20);
    expect(session.state).toBe('binding');
    const closing = session.close();
    releaseBind(); // the bind response arrives after close()
    connections[0]!.destroy();
    const outcome = await Promise.race([
      closing.then(() => 'closed'),
      tick(500).then(() => 'hung'),
    ]);
    expect(outcome).toBe('closed');
    expect(session.state).toBe('closed');
    await tick(100);
    expect(connections).toHaveLength(1); // no reconnect after close
  });
});
