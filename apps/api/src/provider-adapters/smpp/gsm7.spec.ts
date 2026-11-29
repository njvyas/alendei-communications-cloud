import { GSM7_BASIC_CHARS, GSM7_EXTENDED_CHARS } from '@acc/contracts';

import {
  encodeGsm7Unpacked,
  encodeUcs2,
  GSM7_BASIC_ALPHABET,
  GSM7_EXTENSION_ALPHABET,
  gsm7Septets,
} from './gsm7';

describe('GSM-7 and UCS-2 encoding (W1-2)', () => {
  it('has exactly the character sets the contracts segmenter counts', () => {
    expect([...GSM7_BASIC_ALPHABET].sort()).toEqual([...GSM7_BASIC_CHARS].sort());
    expect([...GSM7_EXTENSION_ALPHABET].sort()).toEqual([...GSM7_EXTENDED_CHARS].sort());
  });

  it('encodes the default alphabet one septet per character, at the 3GPP TS 23.038 positions', () => {
    expect([...encodeGsm7Unpacked('@£$A a0\n')]).toEqual([
      0x00, 0x01, 0x02, 0x41, 0x20, 0x61, 0x30, 0x0a,
    ]);
    expect([...encodeGsm7Unpacked('ΔÄäà§¿¡')]).toEqual([0x10, 0x5b, 0x7b, 0x7f, 0x5f, 0x60, 0x40]);
  });

  it('encodes extension characters as escape + septet', () => {
    expect([...encodeGsm7Unpacked('€[]{}|~^\\\f')]).toEqual([
      0x1b, 0x65, 0x1b, 0x3c, 0x1b, 0x3e, 0x1b, 0x28, 0x1b, 0x29, 0x1b, 0x40, 0x1b, 0x3d, 0x1b,
      0x14, 0x1b, 0x2f, 0x1b, 0x0a,
    ]);
    expect(gsm7Septets('€')).toEqual([0x1b, 0x65]);
  });

  it('refuses a character outside GSM-7 and never encodes the escape as a character', () => {
    expect(() => encodeGsm7Unpacked('₹')).toThrow(RangeError);
    expect(gsm7Septets('\u001b')).toBeNull();
  });

  it('encodes UCS-2 big-endian, astral characters as surrogate pairs', () => {
    expect([...encodeUcs2('अ₹')]).toEqual([0x09, 0x05, 0x20, 0xb9]);
    expect([...encodeUcs2('😀')]).toEqual([0xd8, 0x3d, 0xde, 0x00]);
  });
});
