/**
 * SMS Release 1, Wave 1 (W1-2) — the GSM 03.38 default alphabet and its single-shift extension
 * (3GPP TS 23.038 §6.2.1), as unpacked septets: one octet per septet, the form SMPP carries in
 * `short_message` with data_coding 0. Pure; the character sets agree with the contracts
 * segmenter (`GSM7_BASIC_CHARS`, `GSM7_EXTENDED_CHARS`), which the spec asserts.
 */

/** The default alphabet, indexed by septet value 0x00–0x7F. 0x1B is the escape, not a character. */
const BASIC_TABLE =
  '@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞ\u001bÆæßÉ !"#¤%&\'()*+,-./0123456789:;<=>?' +
  '¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà';

export const GSM7_ESCAPE = 0x1b;

/** The single-shift extension table: character → septet following the escape. */
const EXTENSION: ReadonlyArray<readonly [string, number]> = [
  ['\f', 0x0a],
  ['^', 0x14],
  ['{', 0x28],
  ['}', 0x29],
  ['\\', 0x2f],
  ['[', 0x3c],
  ['~', 0x3d],
  [']', 0x3e],
  ['|', 0x40],
  ['€', 0x65],
];

const BASIC = new Map<string, number>();
for (let i = 0; i < BASIC_TABLE.length; i += 1) {
  if (i !== GSM7_ESCAPE) BASIC.set(BASIC_TABLE[i]!, i);
}
const EXTENDED = new Map<string, number>(EXTENSION);

/** Every character of the default alphabet (escape excluded). */
export const GSM7_BASIC_ALPHABET: ReadonlySet<string> = new Set(BASIC.keys());
/** Every character of the single-shift extension table. */
export const GSM7_EXTENSION_ALPHABET: ReadonlySet<string> = new Set(EXTENDED.keys());

if (BASIC_TABLE.length !== 128) {
  throw new Error('GSM-7 default alphabet table must have 128 entries');
}

/** The septets of one character: 1 for the default alphabet, 2 for an extension character. */
export function gsm7Septets(char: string): readonly number[] | null {
  const basic = BASIC.get(char);
  if (basic !== undefined) return [basic];
  const ext = EXTENDED.get(char);
  if (ext !== undefined) return [GSM7_ESCAPE, ext];
  return null;
}

/**
 * Encodes text as unpacked GSM-7 septets. Throws on a character outside both tables; the
 * caller decides the encoding first (the contracts segmenter), so this only fails on misuse.
 */
export function encodeGsm7Unpacked(text: string): Uint8Array {
  const out: number[] = [];
  for (const char of text) {
    const septets = gsm7Septets(char);
    if (septets === null) throw new RangeError('text contains a character outside GSM-7');
    out.push(...septets);
  }
  return Uint8Array.from(out);
}

/** Encodes text as UCS-2 big-endian (UTF-16BE code units; astral characters as surrogate pairs). */
export function encodeUcs2(text: string): Uint8Array {
  const out = new Uint8Array(text.length * 2);
  for (let i = 0; i < text.length; i += 1) {
    const unit = text.charCodeAt(i);
    out[i * 2] = unit >> 8;
    out[i * 2 + 1] = unit & 0xff;
  }
  return out;
}
