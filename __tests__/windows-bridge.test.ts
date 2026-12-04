/*
 * 原生助手 JSON-lines 客户端（windows/lib/bridge.ts）：
 * 分行缓冲、ok/error 匹配、超时、进程退出时拒绝全部 pending、坏行不致命。
 */
import {NativeBridge} from '../windows/lib/bridge';
import type {NativeEvent} from '../windows/lib/bridge';

interface Harness {
  bridge: NativeBridge;
  lines: string[];
  events: NativeEvent[];
  logs: string[];
  fatals: Error[];
  parsed: () => Record<string, unknown>;
}

function harness(overrides: {defaultTimeoutMs?: number} = {}): Harness {
  const lines: string[] = [];
  const events: NativeEvent[] = [];
  const logs: string[] = [];
  const fatals: Error[] = [];
  const bridge = new NativeBridge({
    transport: {
      send: (line: string) => {
        lines.push(line);
      },
      dispose: () => {},
    },
    onEvent: event => events.push(event),
    onLog: message => logs.push(message),
    onFatal: error => fatals.push(error),
    defaultTimeoutMs: overrides.defaultTimeoutMs ?? 1000,
  });
  return {
    bridge,
    lines,
    events,
    logs,
    fatals,
    parsed: () => JSON.parse(lines[lines.length - 1]) as Record<string, unknown>,
  };
}

function ok(id: number, data?: Record<string, unknown>): string {
  return `${JSON.stringify({type: 'ok', id, data})}\n`;
}

describe('native bridge', () => {
  it('writes one JSON command line and resolves on the matching ok', async () => {
    const h = harness();
    const pending = h.bridge.request('scan', {durationMs: 4000}, 500);
    expect(h.parsed()).toEqual({type: 'cmd', id: 1, command: 'scan', durationMs: 4000});
    expect(h.lines[0].endsWith('\n')).toBe(true);
    h.bridge.handleData(ok(1, {accepted: true}));
    await expect(pending).resolves.toEqual({accepted: true});
    expect(h.bridge.pendingCount).toBe(0);
  });

  it('reassembles lines split across chunks and tolerates CRLF', async () => {
    const h = harness();
    const pending = h.bridge.request('ping', {}, 500);
    const line = ok(1, {inputSize: 3}).replace('\n', '\r\n');
    h.bridge.handleData(line.slice(0, 10));
    h.bridge.handleData(line.slice(10, 25));
    h.bridge.handleData(line.slice(25));
    await expect(pending).resolves.toEqual({inputSize: 3});
  });

  it('rejects with the helper error code and message', async () => {
    const h = harness();
    const pending = h.bridge.request('connect', {address: 'AA'}, 500);
    h.bridge.handleData(
      `${JSON.stringify({type: 'error', id: 1, error: {code: 'ble_failed', message: '没有响应'}})}\n`,
    );
    await expect(pending).rejects.toThrow('没有响应（ble_failed）');
  });

  it('keeps working after a broken or unknown line', async () => {
    const h = harness();
    const pending = h.bridge.request('ping', {}, 500);
    h.bridge.handleData('这不是 JSON\n');
    h.bridge.handleData('[]\n');
    h.bridge.handleData(`${JSON.stringify({type: 'ok', id: 99})}\n`);
    h.bridge.handleData(`${JSON.stringify({type: 'mystery', id: 1})}\n`);
    h.bridge.handleData(ok(1, {inputSize: 0}));
    await expect(pending).resolves.toEqual({inputSize: 0});
    expect(h.logs.some(message => message.includes('无法解析'))).toBe(true);
    expect(h.logs.some(message => message.includes('未匹配'))).toBe(true);
    expect(h.logs.some(message => message.includes('未知原生消息'))).toBe(true);
  });

  it('routes the four event kinds and drops malformed ones', async () => {
    const h = harness();
    const send = (payload: Record<string, unknown>) =>
      h.bridge.handleData(`${JSON.stringify({type: 'event', ...payload})}\n`);
    send({event: 'state', state: 'READY', detail: '已连接', address: 'AA:BB'});
    send({event: 'device', device: {address: 'AA', name: 'Leaptic', rssi: -60, addressType: 'Random', hasCommandService: true}});
    send({event: 'notification', data: 'AAAA', monotonicMs: 12.5});
    send({event: 'log', message: '扫描中'});
    send({event: 'state', state: 'BROKEN', detail: ''});
    send({event: 'device', device: {name: '没有地址'}});
    send({event: 'notification', data: 'AAAA'});
    send({event: 'log', message: 42});
    send({event: 'nope'});

    expect(h.events).toEqual([
      {type: 'event', event: 'state', state: 'READY', detail: '已连接', address: 'AA:BB'},
      {
        type: 'event',
        event: 'device',
        device: {
          address: 'AA',
          name: 'Leaptic',
          rssi: -60,
          source: 'ADVERTISEMENT',
          addressType: 'Random',
          hasCommandService: true,
        },
      },
      {type: 'event', event: 'notification', data: 'AAAA', monotonicMs: 12.5},
      {type: 'event', event: 'log', message: '扫描中'},
    ]);
    expect(h.logs.filter(message => message.startsWith('忽略'))).toHaveLength(5);
  });

  it('times out a command without killing the stream', async () => {
    const h = harness();
    const pending = h.bridge.request('connect', {address: 'AA'}, 20);
    await expect(pending).rejects.toThrow(/原生命令超时：connect/);
    expect(h.bridge.pendingCount).toBe(0);
    expect(h.bridge.isAlive).toBe(true);
  });

  it('rejects every pending request when the helper exits', async () => {
    const h = harness();
    const first = h.bridge.request('ping', {}, 5000);
    const second = h.bridge.request('scan', {}, 5000);
    h.bridge.handleExit('原生助手已退出');
    await expect(first).rejects.toThrow('原生助手已退出');
    await expect(second).rejects.toThrow('原生助手已退出');
    expect(h.bridge.pendingCount).toBe(0);
    expect(h.bridge.isAlive).toBe(false);
    expect(h.fatals).toHaveLength(1);
    await expect(h.bridge.request('ping')).rejects.toThrow('原生助手未运行');
  });

  it('fails the request when the pipe is already closed', async () => {
    const logs: string[] = [];
    const bridge = new NativeBridge({
      transport: {
        send: () => {
          throw new Error('EPIPE');
        },
        dispose: () => {},
      },
      onEvent: () => {},
      onLog: message => logs.push(message),
      onFatal: () => {},
      defaultTimeoutMs: 500,
    });
    await expect(bridge.request('ping')).rejects.toThrow('无法写入原生助手：EPIPE');
    expect(bridge.pendingCount).toBe(0);
  });
});
