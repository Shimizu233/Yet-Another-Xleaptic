/*
 * Contains adaptations of xleaptic's RingClient and GesturePanel behavior.
 * Upstream license: Apache-2.0; see LICENSE-APACHE and NOTICE.
 * Modifications: TypeScript native-port boundary, recovery and reconciliation.
 */
import {DeviceEventEmitter} from 'react-native';
import type {EmitterSubscription} from 'react-native';
import {base64ToBytes, bytesToBase64} from './base64';
import {
  buttonEvent,
  errorCode,
  EVENT_MODE,
  findRingCommand,
  Gesture,
  GestureDecoder,
  matches,
  modeFromReply,
  readGestureMode,
  TAP_WINDOW_MS,
  writeGestureMode,
} from './protocol';
import type {Spec} from '../native/NativeRingControl';
import type {ConnectionState, DeviceItem, RingEvent} from '../native/events';

export const RING_EVENT = 'YetAnotherXleapticRingEvent';

interface ActiveRequest {
  id: number;
  opcode: number;
  serial: boolean;
  expectReply: boolean;
  accept?: (frame: Uint8Array) => boolean;
  writeDone: boolean;
  reply: Uint8Array | null;
  resolve: (frame: Uint8Array | null) => void;
  reject: (error: Error) => void;
  timeout: ReturnType<typeof setTimeout>;
}

interface Callbacks {
  onState: (state: ConnectionState, detail: string, address?: string) => void;
  onDevice: (device: DeviceItem) => void;
  onLog: (message: string) => void;
  onGesture: (gesture: Gesture) => void;
  onAccessibility: (enabled: boolean) => void;
  onBusy: (busy: boolean) => void;
}

export class RingController {
  private subscription: EmitterSubscription | null = null;
  private active: ActiveRequest | null = null;
  private nextRequestId = 1;
  private decoder = new GestureDecoder();
  private tapTimer: ReturnType<typeof setTimeout> | null = null;
  private state: ConnectionState = 'IDLE';

  constructor(private readonly native: Spec, private readonly callbacks: Callbacks) {}

  start(): void {
    if (this.subscription) return;
    this.subscription = DeviceEventEmitter.addListener(RING_EVENT, event => {
      this.handleEvent(event as RingEvent);
    });
    try {
      this.handleEvent(JSON.parse(this.native.getState()) as RingEvent);
    } catch {
      this.callbacks.onLog('无法读取原生连接快照，请重新扫描连接');
    }
  }

  dispose(): void {
    this.subscription?.remove();
    this.subscription = null;
    this.clearTapTimer();
    this.failActive(new Error('控制页面已关闭'));
  }

  startScan(): void {
    this.clearTapTimer();
    this.decoder.reset();
    this.native.startScan();
  }

  stopScan(): void {
    this.native.stopScan();
  }

  connect(address: string): void {
    this.clearTapTimer();
    this.decoder.reset();
    this.native.connect(address);
  }

  disconnect(): void {
    this.clearTapTimer();
    this.decoder.reset();
    this.failActive(new Error('已断开连接'));
    this.native.disconnect();
  }

  async findRing(): Promise<void> {
    await this.send(findRingCommand(), {expectReply: false, timeoutMs: 5000});
  }

  async readModeForReconcile(): Promise<number> {
    this.callbacks.onBusy(true);
    this.clearTapTimer();
    this.decoder.reset();
    try {
      return await this.readMode();
    } finally {
      this.callbacks.onBusy(false);
    }
  }

  async setCustomMode(
    enabled: boolean,
    previousMode: number | null,
    onOriginalMode?: (mode: number) => void,
  ): Promise<number | null> {
    this.callbacks.onBusy(true);
    this.clearTapTimer();
    this.decoder.reset();
    let current: number | null = null;
    let original: number | null = previousMode;
    let target = enabled ? EVENT_MODE : previousMode ?? 0;
    try {
      current = await this.readMode();
      original = previousMode ?? current;
      if (enabled) {
        if (previousMode === null) onOriginalMode?.(current);
        target = EVENT_MODE;
        if (current !== target) {
          await this.send(writeGestureMode(0), {expectReply: false, timeoutMs: 4000});
        }
      } else {
        target = previousMode ?? current;
        // Another app may already have selected a new non-event mode. Do not overwrite it.
        if (current !== EVENT_MODE && current !== 0) target = current;
      }
      if (current !== target) {
        await this.send(writeGestureMode(target), {expectReply: false, timeoutMs: 4000});
      }
      const verified = await this.readMode();
      if (verified !== target) throw new Error(`模式回读为 ${verified}，预期 ${target}`);
      this.callbacks.onLog(enabled ? '自定义手势已启用并回读确认' : '已恢复先前的触控模式');
      return original;
    } catch (error) {
      const rollback = enabled ? original : current;
      if (current !== null && rollback !== null && this.state === 'READY') {
        try {
          await this.send(writeGestureMode(rollback), {expectReply: false, timeoutMs: 4000});
          const restored = await this.readMode();
          if (restored !== rollback) throw new Error(`补偿回读为 ${restored}`);
          this.callbacks.onLog(`模式切换失败，已补偿恢复到 ${rollback}`);
        } catch (restoreError) {
          this.callbacks.onLog(`补偿恢复未完成：${String(restoreError)}；重连后请重试模式切换`);
        }
      }
      throw error;
    } finally {
      this.callbacks.onBusy(false);
    }
  }

  private async readMode(): Promise<number> {
    const reply = await this.send(readGestureMode(), {
      expectReply: true,
      accept: frame => modeFromReply(frame) !== null,
      timeoutMs: 4000,
    });
    const mode = reply ? modeFromReply(reply) : null;
    if (mode === null) throw new Error('未读到有效的手势模式');
    return mode;
  }

  private send(
    packet: Uint8Array,
    options: {
      serial?: boolean;
      expectReply: boolean;
      accept?: (frame: Uint8Array) => boolean;
      timeoutMs: number;
    },
  ): Promise<Uint8Array | null> {
    if (this.state !== 'READY') return Promise.reject(new Error('戒指尚未连接就绪'));
    if (this.active) return Promise.reject(new Error('戒指正忙，请稍后再试'));
    const id = this.nextRequestId++;
    return new Promise((resolve, reject) => {
      const request: ActiveRequest = {
        id,
        opcode: packet[0] >= 128 ? packet[0] - 128 : packet[0],
        serial: options.serial === true,
        expectReply: options.expectReply,
        accept: options.accept,
        writeDone: false,
        reply: null,
        resolve,
        reject,
        timeout: setTimeout(() => {
          if (this.active?.id !== id) return;
          if (request.writeDone) {
            this.callbacks.onLog('戒指响应超时；GATT 写入已完成，保持连接');
            this.failActive(new Error('戒指响应超时'));
          } else {
            this.callbacks.onLog('GATT 写入回调超时，已断开以避免后续写入串台');
            this.native.disconnect();
            this.failActive(new Error('戒指写入超时'));
          }
        }, options.timeoutMs),
      };
      this.active = request;
      try {
        this.native.writeCommand(id, bytesToBase64(packet), request.serial);
      } catch (error) {
        this.failActive(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  private handleEvent(event: RingEvent): void {
    switch (event.type) {
      case 'state':
        this.state = event.state;
        if (event.state !== 'READY') {
          this.clearTapTimer();
          this.decoder.reset();
          this.failActive(new Error(event.detail || '连接状态已变化'));
        }
        this.callbacks.onState(event.state, event.detail, event.address);
        break;
      case 'device':
        this.callbacks.onDevice(event.device);
        break;
      case 'notification':
        this.handleNotification(event.serial, event.data, event.monotonicMs);
        break;
      case 'writeResult':
        this.handleWriteResult(event.requestId, event.success, event.detail);
        break;
      case 'log':
        this.callbacks.onLog(event.message);
        break;
      case 'accessibility':
        this.callbacks.onAccessibility(event.enabled);
        break;
      case 'actionResult':
        this.callbacks.onLog(event.message);
        break;
    }
  }

  private handleWriteResult(requestId: number, success: boolean, detail: string): void {
    const request = this.active;
    if (!request || request.id !== requestId) return;
    if (!success) {
      this.failActive(new Error(detail || '蓝牙写入失败'));
      return;
    }
    request.writeDone = true;
    this.completeIfReady(request);
  }

  private handleNotification(serial: boolean, data: string, monotonicMs: number): void {
    let frame: Uint8Array;
    try {
      frame = base64ToBytes(data);
    } catch {
      this.callbacks.onLog('收到无法解码的蓝牙数据');
      return;
    }
    if (!serial && (this.state === 'READY' || this.active)) {
      const event = buttonEvent(frame);
      if (event !== 0) {
        this.acceptTouch(event, monotonicMs);
        return;
      }
    }
    const request = this.active;
    if (!request || !request.expectReply || request.serial !== serial || !matches(frame, request.opcode)) {
      return;
    }
    const deviceError = errorCode(frame);
    if (deviceError >= 0) {
      this.failActive(new Error(`戒指返回错误 0x${deviceError.toString(16)}`));
      return;
    }
    if (request.accept && !request.accept(frame)) return;
    request.reply = frame;
    this.completeIfReady(request);
  }

  private completeIfReady(request: ActiveRequest): void {
    if (!request.writeDone || (request.expectReply && request.reply === null)) return;
    clearTimeout(request.timeout);
    this.active = null;
    request.resolve(request.reply);
  }

  private failActive(error: Error): void {
    const request = this.active;
    if (!request) return;
    clearTimeout(request.timeout);
    this.active = null;
    request.reject(error);
  }

  private acceptTouch(event: number, now: number): void {
    if (this.tapTimer) clearTimeout(this.tapTimer);
    const gestures = this.decoder.accept(event, now);
    gestures.forEach(this.callbacks.onGesture);
    if (this.decoder.hasPendingTaps()) {
      this.tapTimer = setTimeout(() => {
        this.tapTimer = null;
        this.decoder.flush().forEach(this.callbacks.onGesture);
      }, TAP_WINDOW_MS);
    }
  }

  private clearTapTimer(): void {
    if (this.tapTimer) clearTimeout(this.tapTimer);
    this.tapTimer = null;
  }
}
