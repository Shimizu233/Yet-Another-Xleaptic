/*
 * Adapted from xleaptic (https://github.com/uiharuayako/xleaptic).
 * Upstream license: Apache-2.0; see LICENSE-APACHE and NOTICE.
 * Modification: cross-language TypeScript implementation for YAXleaptic.
 */
export const TAP_WINDOW_MS = 450;
export const EVENT_MODE = 9;

export const Gestures = [
  'SWIPE_UP',
  'SWIPE_DOWN',
  'SINGLE_TAP',
  'DOUBLE_TAP',
  'TRIPLE_TAP',
  'LONG_PRESS',
] as const;
export type Gesture = (typeof Gestures)[number];

export const GestureLabels: Record<Gesture, string> = {
  SWIPE_UP: '上滑',
  SWIPE_DOWN: '下滑',
  SINGLE_TAP: '单击',
  DOUBLE_TAP: '双击',
  TRIPLE_TAP: '三击',
  LONG_PRESS: '长按',
};

export const Actions = [
  'NONE',
  'PLAY',
  'NEXT',
  'PREVIOUS',
  'LOUDER',
  'QUIETER',
  'SOUND',
  'VIBRATE_RING',
  'LAUNCH',
  'BROADCAST',
  'SHUTTER',
  'TAP',
  'SWIPE_UP',
  'SWIPE_DOWN',
  'SWIPE_LEFT',
  'SWIPE_RIGHT',
] as const;
export type ActionType = (typeof Actions)[number];

export const ActionLabels: Record<ActionType, string> = {
  NONE: '不执行动作',
  PLAY: '播放 / 暂停',
  NEXT: '下一首',
  PREVIOUS: '上一首',
  LOUDER: '增大媒体音量',
  QUIETER: '减小媒体音量',
  SOUND: '让手机响一声',
  VIBRATE_RING: '让戒指震动',
  LAUNCH: '打开指定应用',
  BROADCAST: '通知自动化应用',
  SHUTTER: '相机快门（坐标点按）',
  TAP: '点按屏幕',
  SWIPE_UP: '向上滑屏',
  SWIPE_DOWN: '向下滑屏',
  SWIPE_LEFT: '向左滑屏',
  SWIPE_RIGHT: '向右滑屏',
};

export interface ActionBinding {
  action: ActionType;
  argument: string;
  label: string;
  x: number;
  y: number;
}

export const emptyBinding = (): ActionBinding => ({
  action: 'NONE',
  argument: '',
  label: '',
  x: 50,
  y: 50,
});

function checksum(frame: Uint8Array): number {
  let sum = 0;
  for (let i = 0; i < 15; i += 1) sum = (sum + frame[i]) % 256;
  return sum;
}

function normalizedOpcode(value: number): number {
  return value >= 128 ? value - 128 : value;
}

export function command(opcode: number, ...payload: number[]): Uint8Array {
  if (opcode < 0 || opcode > 255 || payload.length > 14) {
    throw new Error('无效的命令或载荷长度');
  }
  const frame = new Uint8Array(16);
  frame[0] = opcode;
  payload.forEach((value, index) => {
    if (value < 0 || value > 255 || !Number.isInteger(value)) {
      throw new Error('载荷必须是 0–255 的整数');
    }
    frame[index + 1] = value;
  });
  frame[15] = checksum(frame);
  return frame;
}

export function matches(frame: Uint8Array, opcode: number): boolean {
  return frame.length === 16 && normalizedOpcode(frame[0]) === opcode && frame[15] === checksum(frame);
}

export function errorCode(frame: Uint8Array): number {
  return frame[0] >= 128 ? frame[1] : -1;
}

export const readGestureMode = (): Uint8Array => command(59, 1, 0);
export const writeGestureMode = (mode: number): Uint8Array => command(59, 2, 0, mode);
export const findRingCommand = (): Uint8Array => command(80, 0x55, 0xaa);

export function modeFromReply(frame: Uint8Array): number | null {
  if (!matches(frame, 59) || errorCode(frame) >= 0 || frame[1] !== 1 || frame[2] !== 0) {
    return null;
  }
  return frame[3];
}

/** Returns 1=down, 2=up, 3=tap, 4=long press; zero means not a touch event. */
export function buttonEvent(frame: Uint8Array): number {
  if (
    frame.length !== 16 ||
    (frame[0] !== 0x73 && frame[0] !== 0x78) ||
    frame[1] !== 0x2d ||
    !matches(frame, frame[0])
  ) {
    return 0;
  }
  const event = frame[2];
  return event >= 1 && event <= 4 ? event : 0;
}

/** State-only decoder: timers and monotonic timestamps belong to the caller. */
export class GestureDecoder {
  private taps = 0;
  private lastTap = 0;

  accept(event: number, now: number): Gesture[] {
    const output: Gesture[] = [];
    if (event === 3) {
      if (this.taps > 0 && now - this.lastTap > TAP_WINDOW_MS) {
        output.push(...this.flush());
      }
      this.lastTap = now;
      this.taps += 1;
      if (this.taps === 3) {
        this.reset();
        output.push('TRIPLE_TAP');
      }
    } else if (event === 1 || event === 2 || event === 4) {
      output.push(...this.flush());
      output.push(event === 1 ? 'SWIPE_DOWN' : event === 2 ? 'SWIPE_UP' : 'LONG_PRESS');
    }
    return output;
  }

  hasPendingTaps(): boolean {
    return this.taps !== 0;
  }

  flush(): Gesture[] {
    const count = this.taps;
    this.reset();
    if (count === 0) return [];
    return [count === 1 ? 'SINGLE_TAP' : 'DOUBLE_TAP'];
  }

  reset(): void {
    this.taps = 0;
  }
}
