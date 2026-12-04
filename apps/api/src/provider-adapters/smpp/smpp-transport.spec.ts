import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { type AddressInfo, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createSecureContext,
  createServer as createTlsServer,
  type Server as TlsServer,
} from 'node:tls';

import * as smpp from '@semyonf/smpp';

import {
  assertSmppStandardTlvs,
  registerSmppVendorTlvs,
  SMPP_LIBRARY_CONNECTOR,
  SmppConnectError,
  SmppTlvRegistryConflict,
  vendorTlvName,
} from './smpp-transport';

/** W1-6: the library wrapper. No real SMSC; loopback and spies only. */
const noHandlers = { onDeliverSm: () => 0, onClose: () => undefined, onFault: () => undefined };
const libTlvsById = smpp.tlvsById as unknown as Record<number, { tag: string; type: unknown }>;

describe('process-wide TLV registry', () => {
  it('finds the standard TLVs defined as ACC encodes them', () => {
    expect(() => assertSmppStandardTlvs()).not.toThrow();
  });

  it('registers vendor tags under ACC names as octet strings, idempotently', () => {
    registerSmppVendorTlvs([0x2001, 0x2002]);
    registerSmppVendorTlvs([0x2001]);
    expect(libTlvsById[0x2001]!.tag).toBe(vendorTlvName(0x2001));
    expect(libTlvsById[0x2001]!.type).toBe(
      (smpp.types as unknown as { tlv: { buffer: unknown } }).tlv.buffer,
    );
  });

  it('refuses a tag someone else defined in the process-wide table', () => {
    smpp.addTLV('someone_else', {
      id: 0x2101,
      type: (smpp.types as never as { tlv: { buffer: unknown } }).tlv.buffer,
    });
    expect(() => registerSmppVendorTlvs([0x2101])).toThrow(SmppTlvRegistryConflict);
  });

  it('refuses a tag ACC registered whose type was changed afterwards', () => {
    registerSmppVendorTlvs([0x2201]);
    smpp.addTLV(vendorTlvName(0x2201), {
      id: 0x2201,
      type: (smpp.types as unknown as { tlv: { int8: unknown } }).tlv.int8,
    });
    expect(() => registerSmppVendorTlvs([0x2201])).toThrow(/already defined/);
  });

  it('refuses tags outside the vendor range, and registers nothing when any tag is refused', () => {
    expect(() => registerSmppVendorTlvs([0x0424])).toThrow(/vendor range/);
    smpp.addTLV('foreign_2302', {
      id: 0x2302,
      type: (smpp.types as never as { tlv: { buffer: unknown } }).tlv.buffer,
    });
    expect(() => registerSmppVendorTlvs([0x2301, 0x2302])).toThrow(SmppTlvRegistryConflict);
    expect(libTlvsById[0x2301]).toBeUndefined();
  });
});

describe('SMPP_LIBRARY_CONNECTOR', () => {
  it('verifies TLS certificates against the host and turns off the library debug and keepalive', async () => {
    const fakeSession = Object.assign(new EventEmitter(), { destroy: jest.fn(), send: jest.fn() });
    const connect = jest.fn().mockReturnValue(fakeSession);
    let isolated!: typeof import('./smpp-transport');
    jest.isolateModules(() => {
      jest.doMock('@semyonf/smpp', () => ({ ...jest.requireActual('@semyonf/smpp'), connect }));
      isolated = jest.requireActual('./smpp-transport');
    });
    const pending = isolated.SMPP_LIBRARY_CONNECTOR.connect(
      { host: 'smsc.test.invalid', port: 3550, transport: 'tls', connectTimeoutMs: 1000 },
      noHandlers,
    );
    fakeSession.emit('secureConnect');
    await expect(pending).resolves.toBeDefined();
    const options = connect.mock.calls[0]![0] as Record<string, unknown>;
    expect(options).toMatchObject({
      host: 'smsc.test.invalid',
      port: 3550,
      tls: true,
      rejectUnauthorized: true,
      servername: 'smsc.test.invalid',
      debug: false,
      auto_enquire_link_response: true,
      auto_unbind_response: true,
    });
    expect(options).not.toHaveProperty('auto_enquire_link_period');
    expect(options).not.toHaveProperty('response_timeout');
    jest.dontMock('@semyonf/smpp');
  });

  it('rejects a refused connection with a code only', async () => {
    const server = createServer();
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as { port: number }).port;
    await new Promise<void>((r) => server.close(() => r()));
    const error = await SMPP_LIBRARY_CONNECTOR.connect(
      { host: '127.0.0.1', port, transport: 'tcp', connectTimeoutMs: 1000 },
      noHandlers,
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SmppConnectError);
    expect(error).toMatchObject({
      code: 'ECONNREFUSED',
      message: 'SMPP connection failed (ECONNREFUSED)',
    });
  });

  it('reports not_sent when the socket is not writable, and unknown when the connection closes awaiting a response', async () => {
    const server = createServer((socket) => socket.on('data', () => undefined)); // reads, never answers
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as { port: number }).port;
    let closed = 0;
    const connection = await SMPP_LIBRARY_CONNECTOR.connect(
      { host: '127.0.0.1', port, transport: 'tcp', connectTimeoutMs: 1000 },
      { ...noHandlers, onClose: () => (closed += 1) },
    );
    const awaiting = connection.enquireLink(5_000);
    connection.destroy();
    await expect(awaiting).resolves.toEqual({ kind: 'unknown', reason: 'session_closed' });
    expect(closed).toBe(1);
    await expect(connection.enquireLink(100)).resolves.toEqual({ kind: 'not_sent' });
    await new Promise<void>((r) => server.close(() => r()));
  });

  it('reports a response timeout as unknown', async () => {
    const server = createServer((socket) => socket.on('data', () => undefined));
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as { port: number }).port;
    const connection = await SMPP_LIBRARY_CONNECTOR.connect(
      { host: '127.0.0.1', port, transport: 'tcp', connectTimeoutMs: 1000 },
      noHandlers,
    );
    await expect(connection.enquireLink(50)).resolves.toEqual({
      kind: 'unknown',
      reason: 'response_timeout',
    });
    connection.destroy();
    await new Promise<void>((r) => server.close(() => r()));
  });
});

/**
 * P0-REV-03 (ADR-013 §2.4 item 3): when the connector dials a PINNED IP literal, TLS hostname
 * verification must still be done against the ORIGINAL host name, passed as `servername`.
 * Proven with the production SMPP library (`@semyonf/smpp`, which hands its options to
 * `tls.connect`) against a loopback TLS listener whose certificate names only
 * `smsc.example.test`. Keys and certificates are generated per run with the system `openssl`;
 * nothing leaves the machine and no SMPP PDU is exchanged (the test stops at the handshake).
 *
 * Platform limitation: the suite is skipped where no `openssl` binary is on PATH.
 */
const ORIGINAL_HOST = 'smsc.example.test';
const PINNED_IP = '127.0.0.1';

function opensslAvailable(): boolean {
  try {
    execFileSync('openssl', ['version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

const describeIfOpenssl = opensslAvailable() ? describe : describe.skip;

describeIfOpenssl('TLS to a pinned IP keeps hostname verification (P0-REV-03)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'acc-smpp-tls-pin-'));
  let ca: Buffer;
  let server: TlsServer;
  let port: number;
  const sniSeen: string[] = [];

  beforeAll(async () => {
    const f = (n: string) => join(dir, n);
    const run = (args: string[]) => execFileSync('openssl', args, { cwd: dir, stdio: 'ignore' });
    run([
      'req',
      '-x509',
      '-newkey',
      'ec',
      '-pkeyopt',
      'ec_paramgen_curve:prime256v1',
      '-nodes',
      '-keyout',
      f('ca.key'),
      '-out',
      f('ca.crt'),
      '-days',
      '1',
      '-subj',
      '/CN=acc-test-ca',
    ]);
    run([
      'req',
      '-newkey',
      'ec',
      '-pkeyopt',
      'ec_paramgen_curve:prime256v1',
      '-nodes',
      '-keyout',
      f('leaf.key'),
      '-out',
      f('leaf.csr'),
      '-subj',
      `/CN=${ORIGINAL_HOST}`,
    ]);
    writeFileSync(
      f('leaf.ext'),
      `subjectAltName=DNS:${ORIGINAL_HOST}\nextendedKeyUsage=serverAuth\n`,
    );
    run([
      'x509',
      '-req',
      '-in',
      f('leaf.csr'),
      '-CA',
      f('ca.crt'),
      '-CAkey',
      f('ca.key'),
      '-CAcreateserial',
      '-out',
      f('leaf.crt'),
      '-days',
      '1',
      '-extfile',
      f('leaf.ext'),
    ]);
    ca = readFileSync(f('ca.crt'));
    const key = readFileSync(f('leaf.key'));
    const cert = readFileSync(f('leaf.crt'));
    const context = createSecureContext({ key, cert });
    server = createTlsServer(
      {
        key,
        cert,
        minVersion: 'TLSv1.2',
        // Records the SNI the client sent, during the handshake (before the client can hang up).
        SNICallback: (servername, callback) => {
          sniSeen.push(servername);
          callback(null, context);
        },
      },
      (socket) => {
        socket.on('error', () => undefined);
        socket.end();
      },
    );
    server.on('tlsClientError', () => undefined);
    await new Promise<void>((resolve) => server.listen(0, PINNED_IP, () => resolve()));
    port = (server.address() as AddressInfo).port;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  });

  /** Dials the pinned IP through the SMPP library; resolves with the outcome of the handshake. */
  function dial(
    extra: Record<string, unknown>,
  ): Promise<{ ok: boolean; code?: string; remote?: string }> {
    return new Promise((resolve) => {
      const session = smpp.connect({
        host: PINNED_IP,
        port,
        tls: true,
        rejectUnauthorized: true,
        minVersion: 'TLSv1.2',
        ca,
        connectTimeout: 3000,
        debug: false,
        ...extra,
      } as never);
      let done = false;
      const finish = (r: { ok: boolean; code?: string; remote?: string }) => {
        if (done) return;
        done = true;
        session.destroy();
        resolve(r);
      };
      session.once('secureConnect', () =>
        finish({
          ok: true,
          remote: (session as unknown as { remoteAddress?: string }).remoteAddress,
        }),
      );
      session.once('error', (e: { code?: string }) => finish({ ok: false, code: e.code }));
    });
  }

  it('connects to the pinned IP when servername is the original host; SNI carries the host, not the IP', async () => {
    sniSeen.length = 0;
    const r = await dial({ servername: ORIGINAL_HOST });
    expect(r).toEqual({ ok: true, remote: PINNED_IP });
    expect(sniSeen).toEqual([ORIGINAL_HOST]);
  });

  it('refuses when servername is omitted: the IP is not in the certificate, and no SNI is sent', async () => {
    sniSeen.length = 0;
    expect(await dial({})).toEqual({ ok: false, code: 'ERR_TLS_CERT_ALTNAME_INVALID' });
    expect(sniSeen).toEqual([]);
  });

  it('refuses when servername names another host: pinning cannot launder a certificate', async () => {
    expect(await dial({ servername: 'other.example.test' })).toEqual({
      ok: false,
      code: 'ERR_TLS_CERT_ALTNAME_INVALID',
    });
  });

  it('refuses an untrusted chain even with the right servername (rejectUnauthorized stays on)', async () => {
    const r = await dial({ servername: ORIGINAL_HOST, ca: undefined });
    expect(r.ok).toBe(false);
    expect(r.code).toMatch(
      /^(UNABLE_TO_VERIFY_LEAF_SIGNATURE|SELF_SIGNED_CERT_IN_CHAIN|UNABLE_TO_GET_ISSUER_CERT_LOCALLY)$/,
    );
  });
});
