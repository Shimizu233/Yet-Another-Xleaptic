/* eslint-disable no-bitwise -- Base64 is intentionally a byte-level codec. */
const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

export function bytesToBase64(input: Uint8Array): string {
  let output = '';
  for (let i = 0; i < input.length; i += 3) {
    const a = input[i];
    const hasB = i + 1 < input.length;
    const hasC = i + 2 < input.length;
    const b = hasB ? input[i + 1] : 0;
    const c = hasC ? input[i + 2] : 0;
    output += ALPHABET[a >> 2];
    output += ALPHABET[((a & 3) << 4) | (b >> 4)];
    output += hasB ? ALPHABET[((b & 15) << 2) | (c >> 6)] : '=';
    output += hasC ? ALPHABET[c & 63] : '=';
  }
  return output;
}

export function base64ToBytes(input: string): Uint8Array {
  const clean = input.replace(/\s/g, '');
  if (clean.length % 4 !== 0 || /[^A-Za-z0-9+/=]/.test(clean)) {
    throw new Error('无效的 Base64 数据');
  }
  const output: number[] = [];
  let accumulator = 0;
  let bits = 0;
  for (const char of clean) {
    if (char === '=') break;
    accumulator = (accumulator << 6) | ALPHABET.indexOf(char);
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      output.push((accumulator >> bits) & 255);
      accumulator &= (1 << bits) - 1;
    }
  }
  return Uint8Array.from(output);
}
