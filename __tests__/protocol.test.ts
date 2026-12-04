/*
 * Test behavior adapted from xleaptic's protocol and touch tests.
 * Upstream license: Apache-2.0; see LICENSE-APACHE and NOTICE.
 * Modification: TypeScript/Jest port with additional binary/config coverage.
 */
import {base64ToBytes, bytesToBase64} from '../src/core/base64';
import {
  buttonEvent,
  command,
  findRingCommand,
  GestureDecoder,
  matches,
  modeFromReply,
  readGestureMode,
  writeGestureMode,
} from '../src/core/protocol';

describe('platform-independent ring protocol', () => {
  it('round-trips arbitrary bytes without Node Buffer', () => {
    const bytes = Uint8Array.from({length: 256}, (_, index) => index);
    expect(base64ToBytes(bytesToBase64(bytes))).toEqual(bytes);
    expect(base64ToBytes(bytesToBase64(command(59, 1, 0)))).toEqual(command(59, 1, 0));
  });

  it('encodes gesture mode and find-ring commands with checksum', () => {
    expect(Array.from(readGestureMode())).toEqual([
      0x3b, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x3c,
    ]);
    expect(Array.from(writeGestureMode(9))).toEqual([
      0x3b, 2, 0, 9, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x46,
    ]);
    expect(Array.from(findRingCommand().slice(0, 3))).toEqual([80, 0x55, 0xaa]);
    for (const frame of [readGestureMode(), writeGestureMode(9), findRingCommand()]) {
      expect(matches(frame, frame[0])).toBe(true);
      const corrupt = frame.slice();
      corrupt[15] = corrupt[15] === 0 ? 1 : 0;
      expect(matches(corrupt, frame[0])).toBe(false);
    }
  });

  it('accepts only valid touch notifications', () => {
    for (const [opcode, event, check] of [
      [0x73, 1, 0xa1],
      [0x78, 2, 0xa7],
      [0x78, 4, 0xa9],
    ]) {
      const frame = Uint8Array.from([
        opcode, 0x2d, event, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, check,
      ]);
      expect(buttonEvent(frame)).toBe(event);
    }
    const tap = command(0x73, 0x2d, 3);
    expect(buttonEvent(tap)).toBe(3);
    expect(buttonEvent(command(0x78, 0x2d, 2))).toBe(2);
    expect(buttonEvent(command(0x73, 0x2c, 3))).toBe(0);
    expect(buttonEvent(command(0xf3, 0x2d, 3))).toBe(0);
    const corrupt = tap.slice();
    corrupt[15] += 1;
    expect(buttonEvent(corrupt)).toBe(0);
  });

  it('ignores write acknowledgement when reading mode', () => {
    expect(modeFromReply(command(59, 2, 0, 9))).toBeNull();
    expect(modeFromReply(command(59, 1, 1, 5))).toBeNull();
    expect(modeFromReply(command(59, 1, 0, 5))).toBe(5);
  });

  it('keeps single, double and triple taps mutually exclusive', () => {
    const decoder = new GestureDecoder();
    expect(decoder.accept(3, 0)).toEqual([]);
    expect(decoder.accept(3, 150)).toEqual([]);
    expect(decoder.accept(3, 300)).toEqual(['TRIPLE_TAP']);
    expect(decoder.flush()).toEqual([]);
    decoder.accept(3, 1000);
    expect(decoder.accept(3, 1500)).toEqual(['SINGLE_TAP']);
    expect(decoder.accept(3, 1700)).toEqual([]);
    expect(decoder.flush()).toEqual(['DOUBLE_TAP']);
  });

  it('flushes pending taps before movement and resets on disconnect', () => {
    const decoder = new GestureDecoder();
    expect(decoder.accept(3, 0)).toEqual([]);
    expect(decoder.accept(2, 100)).toEqual(['SINGLE_TAP', 'SWIPE_UP']);
    expect(decoder.accept(1, 200)).toEqual(['SWIPE_DOWN']);
    expect(decoder.accept(4, 300)).toEqual(['LONG_PRESS']);
    decoder.accept(3, 400);
    decoder.reset();
    expect(decoder.flush()).toEqual([]);
  });

  it('keeps taps at exactly 450ms together and splits them at 451ms', () => {
    const decoder = new GestureDecoder();
    expect(decoder.accept(3, 0)).toEqual([]);
    expect(decoder.accept(3, 450)).toEqual([]);
    expect(decoder.accept(2, 451)).toEqual(['DOUBLE_TAP', 'SWIPE_UP']);

    expect(decoder.accept(3, 500)).toEqual([]);
    expect(decoder.accept(3, 600)).toEqual([]);
    expect(decoder.accept(3, 700)).toEqual(['TRIPLE_TAP']);
    expect(decoder.flush()).toEqual([]);

    expect(decoder.accept(3, 800)).toEqual([]);
    expect(decoder.accept(3, 1251)).toEqual(['SINGLE_TAP']);
    expect(decoder.accept(4, 1300)).toEqual(['SINGLE_TAP', 'LONG_PRESS']);
    expect(decoder.accept(1, 1301)).toEqual(['SWIPE_DOWN']);
  });
});
