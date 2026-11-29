import { EventEmitter } from 'node:events';
import { createServer } from 'node:net';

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
