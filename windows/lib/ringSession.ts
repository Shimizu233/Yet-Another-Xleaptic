/*
 * Contains adaptations of xleaptic's RingClient and GesturePanel behavior.
 * Upstream license: Apache-2.0; see LICENSE-APACHE and NOTICE.
 * Modification: transport-agnostic TypeScript session with dual-source write/reply tracking.
 */
/**
 * 一次连接内的握手/命令/手势解码状态机（与 src/core/RingController.ts 同构，
 * 但把"原生模块"换成可注入的写通道，因此可以完全离线测试）。
 *
 * 关键时序：戒指对写命令的 GATT 完成回调与模式回读的通知是两个独立的异步来源，
 * 任意一个先到都不能丢。这里把两者分别记在 pending 的 written / reply 上，
 * 只有都满足（需要回读时）才 resolve。
 */
import {base64ToBytes, bytesToBase64} from '../../src/core/base64';
import {
  buttonEvent,
  errorCode,
  Gesture,
  GestureDecoder,
  matches,
  modeFromReply,
  readGestureMode,
  TAP_WINDOW_MS,
  writeGestureMode,
} from '../../src/core/protocol';

export interface RingWriter {
  /** 写入一帧 GATT 数据；resolve 表示写入完成（相当于原生的 write ok）。 */
  write(dataBase64: string): Promise<void>;
}

export interface RingSessionEvents {
  onGesture: (gesture: Gesture) => void;
  onLog: (message: string) => void;
}

interface PendingCommand {
  opcode: number;
  label: string;
  expectReply: boolean;
  accept: ((frame: Uint8Array) => boolean) | null;
  written: boolean;
  reply: Uint8Array | null;
  resolve: (frame: Uint8Array | null) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  timeoutMs: number;
}

export const DEFAULT_COMMAND_TIMEOUT_MS = 4000;

export class RingSession {
  private pending: PendingCommand | null = null;
  private ready = false;
  private disposed = false;
  private decoder = new GestureDecoder();
  private tapTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly writer: RingWriter,
    private readonly events: RingSessionEvents,
  ) {}

  get isReady(): boolean {
    return this.ready;
  }

  get isBusy(): boolean {
    return this.pending !== null;
  }

  /** 原生 state 事件驱动；离开 READY 时立刻取消所有等待并清掉点击归组计时器。 */
  setReady(ready: boolean): void {
    if (this.ready === ready) return;
    this.ready = ready;
    this.clearTapTimer();
    this.decoder.reset();
    if (!ready) {
      this.failPending(new Error('连接状态已变化，模式操作已取消'));
    }
  }

  dispose(): void {
    this.disposed = true;
    this.ready = false;
    this.clearTapTimer();
    this.decoder.reset();
    this.failPending(new Error('控制会话已关闭'));
  }

  readMode(timeoutMs = DEFAULT_COMMAND_TIMEOUT_MS): Promise<number> {
    return this.send(readGestureMode(), {
      expectReply: true,
      accept: frame => modeFromReply(frame) !== null,
      timeoutMs,
    }).then(reply => {
      const mode = reply ? modeFromReply(reply) : null;
      if (mode === null) throw new Error('未读到有效的手势模式');
      return mode;
    });
  }

  async writeMode(mode: number, timeoutMs = DEFAULT_COMMAND_TIMEOUT_MS): Promise<void> {
    await this.send(writeGestureMode(mode), {
      expectReply: false,
      accept: null,
      timeoutMs,
    });
  }

  /** [data] 是 base64 的通知负载；[monotonicMs] 来自原生侧单调时钟。 */
  handleNotification(dataBase64: string, monotonicMs: number): void {
    if (this.disposed) return;
    let frame: Uint8Array;
    try {
      frame = base64ToBytes(dataBase64);
    } catch {
      this.events.onLog('收到无法解码的蓝牙数据');
      return;
    }

    if (this.ready) {
      const touch = buttonEvent(frame);
      if (touch !== 0) {
        this.acceptTouch(touch, monotonicMs);
        return;
      }
    }

    const pending = this.pending;
    if (!pending || !matches(frame, pending.opcode)) return;
    const deviceError = errorCode(frame);
    if (deviceError >= 0) {
      this.failPending(new Error(`戒指返回错误 0x${deviceError.toString(16)}`), pending);
      return;
    }
    if (!pending.expectReply) return;
    if (pending.accept && !pending.accept(frame)) return;
    pending.reply = frame;
    this.completeIfReady(pending);
  }

  private send(
    packet: Uint8Array,
    options: {
      expectReply: boolean;
      accept: ((frame: Uint8Array) => boolean) | null;
      timeoutMs: number;
    },
  ): Promise<Uint8Array | null> {
    if (this.disposed) return Promise.reject(new Error('控制会话已关闭'));
    if (!this.ready) return Promise.reject(new Error('戒指尚未连接就绪'));
    if (this.pending) return Promise.reject(new Error('戒指正忙，请稍后再试'));

    const label = packet[0] === 59 ? '模式命令' : `命令 0x${packet[0].toString(16)}`;
    return new Promise<Uint8Array | null>((resolve, reject) => {
      const command: PendingCommand = {
        opcode: packet[0] >= 128 ? packet[0] - 128 : packet[0],
        label,
        expectReply: options.expectReply,
        accept: options.accept,
        written: false,
        reply: null,
        resolve,
        reject,
        timeoutMs: options.timeoutMs,
        timer: setTimeout(() => {
          if (this.pending !== command) return;
          this.events.onLog(`${label}超时（${options.timeoutMs}ms）`);
          this.failPending(
            new Error(
              command.written
                ? '戒指响应超时（写入已完成）'
                : '写入完成回调超时，连接可能已失效',
            ),
            command,
          );
        }, options.timeoutMs),
      };
      this.pending = command;
      this.writer.write(bytesToBase64(packet)).then(
        () => {
          command.written = true;
          this.completeIfReady(command);
        },
        (error: unknown) => {
          this.failPending(
            error instanceof Error ? error : new Error(String(error)),
            command,
          );
        },
      );
    });
  }

  private completeIfReady(command: PendingCommand): void {
    if (this.pending !== command) return;
    if (!command.written) return;
    if (command.expectReply && command.reply === null) return;
    this.pending = null;
    clearTimeout(command.timer);
    command.resolve(command.reply);
  }

  private failPending(error: Error, command: PendingCommand | null = this.pending): void {
    const target = command ?? this.pending;
    if (!target) return;
    if (this.pending === target) this.pending = null;
    clearTimeout(target.timer);
    target.reject(error);
  }

  private acceptTouch(event: number, now: number): void {
    this.clearTapTimer();
    const gestures = this.decoder.accept(event, now);
    for (const gesture of gestures) this.events.onGesture(gesture);
    if (this.decoder.hasPendingTaps()) {
      this.tapTimer = setTimeout(() => {
        this.tapTimer = null;
        for (const gesture of this.decoder.flush()) this.events.onGesture(gesture);
      }, TAP_WINDOW_MS);
    }
  }

  private clearTapTimer(): void {
    if (this.tapTimer !== null) clearTimeout(this.tapTimer);
    this.tapTimer = null;
  }
}
