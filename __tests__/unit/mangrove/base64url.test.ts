/**
 * Tests for mangrove/base64url.ts.
 *
 * Mangrove rejected hand-built JWTs whose base64url output was not
 * byte-exact, so these vectors are the thing that must not regress: they are
 * the RFC 4648 §10 test strings plus a cross-check against Node's own
 * base64url encoder.
 */

import {
  base64UrlDecodeBytes,
  base64UrlDecodeText,
  base64UrlEncodeBytes,
  base64UrlEncodeText,
  utf8Decode,
  utf8Encode,
} from '../../../src/services/mangrove/base64url';

const ascii = (text: string): Uint8Array =>
  Uint8Array.from(text.split('').map((c) => c.charCodeAt(0)));

describe('base64UrlEncodeText', () => {
  it.each([
    ['', ''],
    ['f', 'Zg'],
    ['fo', 'Zm8'],
    ['foo', 'Zm9v'],
    ['foob', 'Zm9vYg'],
    ['fooba', 'Zm9vYmE'],
    ['foobar', 'Zm9vYmFy'],
  ])('encodes %j as %j', (input, expected) => {
    expect(base64UrlEncodeText(input)).toBe(expected);
  });

  it('matches Node base64url for multibyte text', () => {
    const text = 'Café — 東京 🚇 review';
    expect(base64UrlEncodeText(text)).toBe(Buffer.from(text, 'utf8').toString('base64url'));
  });

  it('omits padding', () => {
    expect(base64UrlEncodeText('f')).not.toContain('=');
    expect(base64UrlEncodeText('fo')).not.toContain('=');
  });
});

describe('base64UrlEncodeBytes', () => {
  it('matches Node base64url for arbitrary bytes', () => {
    const bytes = Uint8Array.from({ length: 91 }, (_, i) => (i * 37 + 11) % 256);
    expect(base64UrlEncodeBytes(bytes)).toBe(Buffer.from(bytes).toString('base64url'));
  });

  it('matches Node base64url for every length up to 8', () => {
    for (let length = 0; length <= 8; length++) {
      const bytes = Uint8Array.from({ length }, (_, i) => i * 16 + 1);
      expect(base64UrlEncodeBytes(bytes)).toBe(Buffer.from(bytes).toString('base64url'));
    }
  });
});

describe('base64UrlDecode', () => {
  it('round-trips bytes', () => {
    const bytes = Uint8Array.from({ length: 64 }, (_, i) => (i * 7) % 256);
    expect(Array.from(base64UrlDecodeBytes(base64UrlEncodeBytes(bytes)))).toEqual(
      Array.from(bytes),
    );
  });

  it('round-trips text, including non-ASCII', () => {
    const text = 'null café 東京 🚇';
    expect(base64UrlDecodeText(base64UrlEncodeText(text))).toBe(text);
  });

  it('rejects non-url-safe input', () => {
    expect(() => base64UrlDecodeBytes('ab+/')).toThrow();
  });
});

describe('utf8', () => {
  it('round-trips astral plane characters', () => {
    const text = 'a🚇b';
    expect(utf8Decode(utf8Encode(text))).toBe(text);
  });

  it('encodes ASCII identically to the literal bytes', () => {
    expect(Array.from(utf8Encode('foo'))).toEqual(Array.from(ascii('foo')));
  });

  it('encodes the euro sign as e2 82 ac', () => {
    expect(Array.from(utf8Encode('€'))).toEqual([0xe2, 0x82, 0xac]);
  });
});
