/*
 * 会话状态机（windows/lib/ringSession.ts）：GATT 写完成与模式通知任意先后都能收敛，
 * 非 READY 时清掉点击归组计时器并取消等待中的模式回读。
 */
import {base64ToBytes, bytesToBase64} from '../src/core/base64';
import {command, readGestureMode, writeGestureMode} from '../src/core/protocol';
import type {Gesture} from '../src/core/protocol';
import {RingSession} from '../windows/lib/ringSession';
import type {RingWriter} from '../windows/lib/ringSession';

class FakeWriter implements RingWriter {
  readonly frames: Uint8Array[] = [];
  private readonly waiters: {resolve: () => void; reject: (error: Error) => void}[] = [];

  write(dataBase64: string): Promise<void> {
    this.frames.push(base64ToBytes(dataBase64));
    return new Promise<void>((resolve, reject) => {
      this.waiters.push({resolve, reject});
    });
  }

  get pendingWrites(): number {
    return this.waiters.length;
  }

  async finishNext(): Promise<void> {
    const waiter = this.waiters.shift();
    if (!waiter) throw new Error('没有等待中的写入');
    waiter.resolve();
    await Promise.resolve();
    await Promise.resolve();
  }

  async failNext(error: Error): Promise<void> {
    const waiter = this.waiters.shift();
    if (!waiter) throw new Error('没有等待中的写入');
    waiter.reject(error);
    await Promise.resolve();
    await Promise.resolve();
  }
}

function modeReply(mode: number): string {
  return bytesToBase64(command(59, 1, 0, mode));
}

function touchFrame(event: number): string {
  return bytesToBase64(command(0x73, 0x2d, event));
}

function create() {
  const writer = new FakeWriter();
  const gestures: Gesture[] = [];
  const logs: string[] = [];
  const session = new RingSession(writer, {
    onGesture: gesture => gestures.push(gesture),
    onLog: message => logs.push(message),
  });
  return {writer, gestures, logs, session};
}

describe('ring session', () => {
  it('completes a mode read when the notification arrives before the write ok', async () => {
    const {writer, session} = create();
    session.setReady(true);
    const pending = session.readMode();
    expect(writer.frames[0]).toEqual(readGestureMode());
    session.handleNotification(modeReply(5), 1000);
    await Promise.resolve();
    let settled = false;
    pending.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    await Promise.resolve();
    expect(settled).toBe(false);
    await writer.finishNext();
    await expect(pending).resolves.toBe(5);
  });

  it('completes a mode read when the write ok arrives before the notification', async () => {
    const {writer, session} = create();
    session.setReady(true);
    const pending = session.readMode();
    await writer.finishNext();
    await Promise.resolve();
    session.handleNotification(modeReply(9), 2000);
    await expect(pending).resolves.toBe(9);
  });

  it('ignores the write acknowledgement frame while waiting for a read reply', async () => {
    const {writer, session} = create();
    session.setReady(true);
    const pending = session.readMode();
    session.handleNotification(bytesToBase64(command(59, 2, 0, 9)), 1000);
    await writer.finishNext();
    await Promise.resolve();
    session.handleNotification(modeReply(7), 1100);
    await expect(pending).resolves.toBe(7);
  });

  it('resolves a mode write on the GATT write ok alone', async () => {
    const {writer, session} = create();
    session.setReady(true);
    const pending = session.writeMode(9);
    expect(writer.frames[0]).toEqual(writeGestureMode(9));
    await writer.finishNext();
    await expect(pending).resolves.toBeUndefined();
  });

  it('rejects commands when the ring is not ready or already busy', async () => {
    const {session, writer} = create();
    await expect(session.readMode()).rejects.toThrow('戒指尚未连接就绪');
    session.setReady(true);
    const pending = session.readMode();
    await expect(session.readMode()).rejects.toThrow('戒指正忙');
    await writer.finishNext();
    session.handleNotification(modeReply(1), 10);
    await expect(pending).resolves.toBe(1);
  });

  it('rejects a pending read when the state leaves READY', async () => {
    const {session} = create();
    session.setReady(true);
    const pending = session.readMode();
    session.setReady(false);
    await expect(pending).rejects.toThrow('连接状态已变化');
    expect(session.isReady).toBe(false);
  });

  it('fails on a device error frame', async () => {
    const {session} = create();
    session.setReady(true);
    const pending = session.readMode();
    session.handleNotification(bytesToBase64(command(0xbb, 5)), 1000);
    await expect(pending).rejects.toThrow(/戒指返回错误 0x5/);
  });

  it('propagates a failed write without waiting for the timeout', async () => {
    const {writer, session} = create();
    session.setReady(true);
    const pending = session.readMode();
    await writer.failNext(new Error('写入失败'));
    await expect(pending).rejects.toThrow('写入失败');
  });

  it('logs undecodable notifications instead of throwing', () => {
    const {session, logs} = create();
    session.setReady(true);
    expect(() => session.handleNotification('***', 0)).not.toThrow();
    expect(logs[0]).toMatch(/无法解码/);
  });

  it('debounces taps by 450ms of monotonic helper time', () => {
    jest.useFakeTimers();
    try {
      const {session, gestures} = create();
      session.setReady(true);
      session.handleNotification(touchFrame(3), 0);
      expect(gestures).toEqual([]);
      jest.advanceTimersByTime(450);
      expect(gestures).toEqual(['SINGLE_TAP']);

      session.handleNotification(touchFrame(3), 1000);
      session.handleNotification(touchFrame(3), 1100);
      session.handleNotification(touchFrame(3), 1200);
      expect(gestures).toEqual(['SINGLE_TAP', 'TRIPLE_TAP']);
      jest.advanceTimersByTime(450);
      expect(gestures).toEqual(['SINGLE_TAP', 'TRIPLE_TAP']);
    } finally {
      jest.useRealTimers();
    }
  });

  it('drops pending taps when the connection leaves READY', () => {
    jest.useFakeTimers();
    try {
      const {session, gestures} = create();
      session.setReady(true);
      session.handleNotification(touchFrame(3), 0);
      session.setReady(false);
      jest.advanceTimersByTime(1000);
      expect(gestures).toEqual([]);
    } finally {
      jest.useRealTimers();
    }
  });

  it('stops accepting work after dispose', async () => {
    const {session} = create();
    session.setReady(true);
    const pending = session.readMode();
    session.dispose();
    await expect(pending).rejects.toThrow('控制会话已关闭');
    await expect(session.readMode()).rejects.toThrow('控制会话已关闭');
  });
});
