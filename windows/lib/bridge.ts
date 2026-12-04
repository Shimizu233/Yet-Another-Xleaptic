/**
 * 原生助手的 JSON-lines 协议客户端。
 *
 * 契约（与 windows/native 的实现共同遵守）：
 * - stdin/stdout 都是 UTF-8 JSON，一行一条消息；
 * - 请求 {type:'cmd', id, command, ...参数}；
 * - 每个命令恰好回 {type:'ok', id, data?} 或 {type:'error', id, error:{code,message}}；
 * - 异步事件 {type:'event', event:'state'|'device'|'notification'|'log', ...}。
 *
 * 这里刻意不 import Node 类型：传输层由主进程用 child_process 适配，
 * 于是整条解析/超时/故障传播路径都能在白盒测试里用假传输跑完。
 */
import type {ConnectionState} from '../../src/native/events';

export type JsonValue = string | number | boolean | null | JsonValue[] | {[key: string]: JsonValue};
export type JsonObject = {[key: string]: JsonValue};

export type NativeCommandName =
  | 'scan'
  | 'stopScan'
  | 'connect'
  | 'disconnect'
  | 'write'
  | 'send'
  | 'ping'
  | 'shutdown';

export interface NativeDevice {
  address: string;
  name: string;
  rssi: number;
  source: 'ADVERTISEMENT';
  addressType: 'Public' | 'Random' | null;
  hasCommandService: boolean;
}

export type NativeEvent =
  | {type: 'event'; event: 'state'; state: ConnectionState; detail: string; address?: string}
  | {type: 'event'; event: 'device'; device: NativeDevice}
  | {type: 'event'; event: 'notification'; data: string; monotonicMs: number}
  | {type: 'event'; event: 'log'; message: string};

export interface NativeTransport {
  /** 写入一行（已含换行符）到助手 stdin；管道已关闭时应抛错。 */
  send(line: string): void;
  /** 释放子进程/管道。 */
  dispose(): void;
}

export interface NativeBridgeOptions {
  transport: NativeTransport;
  onEvent: (event: NativeEvent) => void;
  onFatal: (error: Error) => void;
  onLog: (message: string) => void;
  defaultTimeoutMs?: number;
  maxLineBytes?: number;
}

interface PendingRequest {
  id: number;
  command: NativeCommandName;
  resolve: (data: JsonObject | undefined) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

const CONNECTION_STATES: readonly string[] = ['IDLE', 'SCANNING', 'CONNECTING', 'READY'];
const DEFAULT_TIMEOUT_MS = 8000;
const DEFAULT_MAX_LINE_BYTES = 1024 * 1024;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function shorten(text: string, limit = 200): string {
  return text.length <= limit ? text : `${text.slice(0, limit)}…`;
}

export class NativeBridge {
  private readonly transport: NativeTransport;
  private readonly options: NativeBridgeOptions;
  private pending = new Map<number, PendingRequest>();
  private buffer = '';
  private nextId = 1;
  private alive = true;
  private readonly defaultTimeoutMs: number;
  private readonly maxLineBytes: number;

  constructor(options: NativeBridgeOptions) {
    this.options = options;
    this.transport = options.transport;
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxLineBytes = options.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES;
  }

  get isAlive(): boolean {
    return this.alive;
  }

  get pendingCount(): number {
    return this.pending.size;
  }

  request(
    command: NativeCommandName,
    params: JsonObject = {},
    timeoutMs = this.defaultTimeoutMs,
  ): Promise<JsonObject | undefined> {
    if (!this.alive) return Promise.reject(new Error('原生助手未运行'));
    const id = this.nextId;
    this.nextId += 1;
    const message: JsonObject = {...params, type: 'cmd', id, command};
    return new Promise<JsonObject | undefined>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.has(id)) return;
        this.pending.delete(id);
        this.options.onLog(`原生命令超时：${command}`);
        reject(new Error(`原生命令超时：${command}`));
      }, timeoutMs);
      this.pending.set(id, {id, command, resolve, reject, timer});
      try {
        this.transport.send(`${JSON.stringify(message)}\n`);
      } catch (error) {
        this.pending.delete(id);
        clearTimeout(timer);
        const reason = error instanceof Error ? error.message : String(error);
        this.options.onLog(`写入原生助手失败：${reason}`);
        this.failAll(`无法写入原生助手：${reason}`);
        reject(new Error(`无法写入原生助手：${reason}`));
      }
    });
  }

  /** stdout 的每一段数据都交给这里；内部处理跨块的行缓冲。 */
  handleData(chunk: string): void {
    if (!this.alive) return;
    this.buffer += chunk;
    let newline = this.buffer.indexOf('\n');
    while (newline >= 0) {
      const line = this.buffer.slice(0, newline);
      this.buffer = this.buffer.slice(newline + 1);
      this.handleLine(line);
      if (!this.alive) return;
      newline = this.buffer.indexOf('\n');
    }
    if (this.buffer.length > this.maxLineBytes) {
      this.buffer = '';
      this.options.onLog('原生助手输出了超长单行，已丢弃缓冲');
    }
  }

  private handleLine(line: string): void {
    const text = line.replace(/\r$/, '').trim();
    if (text === '') return;
    let message: unknown;
    try {
      message = JSON.parse(text);
    } catch {
      this.options.onLog(`忽略无法解析的原生输出：${shorten(text)}`);
      return;
    }
    if (!isPlainObject(message)) {
      this.options.onLog(`忽略非对象原生输出：${shorten(text)}`);
      return;
    }
    if (message.type === 'ok' || message.type === 'error') {
      this.handleResponse(message);
      return;
    }
    if (message.type === 'event') {
      this.handleEvent(message);
      return;
    }
    this.options.onLog(`忽略未知原生消息：${shorten(text)}`);
  }

  private handleResponse(message: Record<string, unknown>): void {
    const id = message.id;
    if (typeof id !== 'number' || !Number.isInteger(id)) {
      this.options.onLog('忽略缺少 id 的原生响应');
      return;
    }
    const pending = this.pending.get(id);
    if (!pending) {
      this.options.onLog(`忽略未匹配的原生响应 id=${id}`);
      return;
    }
    this.pending.delete(id);
    clearTimeout(pending.timer);
    if (message.type === 'ok') {
      pending.resolve(isPlainObject(message.data) ? (message.data as JsonObject) : undefined);
      return;
    }
    const detail = isPlainObject(message.error) ? message.error : {};
    const code = typeof detail.code === 'string' ? detail.code : 'unknown';
    const text = typeof detail.message === 'string' ? detail.message : '原生助手返回错误';
    pending.reject(new Error(`${text}（${code}）`));
  }

  private handleEvent(message: Record<string, unknown>): void {
    switch (message.event) {
      case 'state': {
        if (typeof message.state !== 'string' || !CONNECTION_STATES.includes(message.state)) {
          this.options.onLog('忽略非法的原生 state 事件');
          return;
        }
        const detail = typeof message.detail === 'string' ? message.detail : '';
        const address = typeof message.address === 'string' ? message.address : undefined;
        this.options.onEvent({
          type: 'event',
          event: 'state',
          state: message.state as ConnectionState,
          detail,
          address,
        });
        return;
      }
      case 'device': {
        if (!isPlainObject(message.device)) {
          this.options.onLog('忽略非法的原生 device 事件');
          return;
        }
        const device = message.device;
        if (typeof device.address !== 'string' || typeof device.name !== 'string') {
          this.options.onLog('忽略缺少地址或名称的 device 事件');
          return;
        }
        const addressType = device.addressType;
        this.options.onEvent({
          type: 'event',
          event: 'device',
          device: {
            address: device.address,
            name: device.name,
            rssi: typeof device.rssi === 'number' ? device.rssi : 0,
            source: 'ADVERTISEMENT',
            addressType:
              addressType === 'Public' || addressType === 'Random' ? addressType : null,
            hasCommandService: device.hasCommandService === true,
          },
        });
        return;
      }
      case 'notification': {
        if (typeof message.data !== 'string') {
          this.options.onLog('忽略缺少数据的 notification 事件');
          return;
        }
        const monotonicMs = message.monotonicMs;
        if (typeof monotonicMs !== 'number' || !Number.isFinite(monotonicMs)) {
          this.options.onLog('忽略缺少 monotonicMs 的 notification 事件');
          return;
        }
        this.options.onEvent({type: 'event', event: 'notification', data: message.data, monotonicMs});
        return;
      }
      case 'log': {
        if (typeof message.message !== 'string') {
          this.options.onLog('忽略缺少文本的 log 事件');
          return;
        }
        this.options.onEvent({type: 'event', event: 'log', message: message.message});
        return;
      }
      default:
        this.options.onLog(`忽略未知原生事件：${shorten(String(message.event))}`);
    }
  }

  /**
   * 子进程退出、管道错误或主进程要关闭时调用：所有等待中的请求立即失败。
   * 主动关闭（restart/quit）传 fatal:false，避免把正常关停记成异常。
   */
  handleExit(reason: string, options: {fatal?: boolean} = {}): void {
    if (!this.alive) return;
    this.failAll(reason);
    if (options.fatal !== false) this.options.onFatal(new Error(reason));
  }

  dispose(reason: string, options: {fatal?: boolean} = {}): void {
    this.handleExit(reason, options);
  }

  private failAll(reason: string): void {
    this.alive = false;
    this.buffer = '';
    const pending = [...this.pending.values()];
    this.pending.clear();
    for (const item of pending) {
      clearTimeout(item.timer);
      item.reject(new Error(reason));
    }
  }
}
