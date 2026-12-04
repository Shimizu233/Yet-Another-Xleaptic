/*
 * Windows 模式切换决策（windows/lib/mode.ts）、恢复流程（windows/lib/recovery.ts）
 * 与注入闸门（windows/lib/actions.ts）。
 */
import {
  normalizeMode,
  planEnableMode,
  planRestoreMode,
  verifyMode,
} from '../windows/lib/mode';
import {enterEventMode, restoreStoredMode} from '../windows/lib/recovery';
import {decideGesture, gestureLogLine} from '../windows/lib/actions';
import {EVENT_MODE} from '../src/core/protocol';
import type {Shortcut} from '../windows/lib/keybind';

const PAGE_UP: Shortcut = {key: 0x21, modifiers: [], label: 'PageUp'};

describe('windows mode planning', () => {
  it('records the original mode and writes 0 before 9 when switching', () => {
    expect(planEnableMode(5, null)).toMatchObject({
      original: 5,
      target: EVENT_MODE,
      writes: [0, EVENT_MODE],
      skipped: false,
      error: null,
    });
    expect(planEnableMode(0, 3)).toMatchObject({
      original: 3,
      target: EVENT_MODE,
      writes: [EVENT_MODE],
      skipped: false,
    });
    const already = planEnableMode(EVENT_MODE, 3);
    expect(already.writes).toEqual([]);
    expect(already.skipped).toBe(true);
    expect(already.original).toBe(3);
  });

  it('does not fabricate an original mode when already in EVENT_MODE', () => {
    const already = planEnableMode(EVENT_MODE, null);
    expect(already.original).toBeNull();
    expect(already.writes).toEqual([]);
    expect(already.error).toBeNull();
  });

  it('replaces a stale saved original after another client selects a new mode', () => {
    const changed = planEnableMode(7, 3);
    expect(changed.original).toBe(7);
    expect(changed.writes).toEqual([0, EVENT_MODE]);
    expect(planEnableMode(EVENT_MODE, 3).original).toBe(3);
    expect(planEnableMode(0, 3).original).toBe(3);
  });

  it('restores only a mode that was actually read and recorded', () => {
    expect(planRestoreMode(EVENT_MODE, 3)).toMatchObject({
      original: 3,
      target: 3,
      writes: [3],
      skipped: false,
      error: null,
    });
    // original=0 只有在启用时真的读到并保存过 0 才合法。
    expect(planRestoreMode(EVENT_MODE, 0)).toMatchObject({
      original: 0,
      target: 0,
      writes: [0],
      skipped: false,
      error: null,
    });
    expect(planRestoreMode(3, 3).skipped).toBe(true);
    const foreign = planRestoreMode(4, 3);
    expect(foreign.skipped).toBe(true);
    expect(foreign.writes).toEqual([]);
    expect(foreign.target).toBe(4);
    expect(foreign.note).toMatch(/其他程序/);
    expect(planRestoreMode(0, 3).writes).toEqual([3]);
  });

  it('fails closed instead of guessing mode 0 when previousMode is unknown', () => {
    const blocked = planRestoreMode(EVENT_MODE, null);
    expect(blocked.writes).toEqual([]);
    expect(blocked.skipped).toBe(false);
    expect(blocked.target).toBe(EVENT_MODE);
    expect(blocked.error).toMatch(/没有保存过原模式/);
    expect(blocked.error).toMatch(/原客户端/);

    // 非事件模式下没有原模式也无需恢复，这不是错误。
    const nothing = planRestoreMode(4, null);
    expect(nothing.writes).toEqual([]);
    expect(nothing.error).toBeNull();
    expect(nothing.skipped).toBe(true);
  });

  it('verifies read-back and normalises stored modes', () => {
    expect(verifyMode(EVENT_MODE, EVENT_MODE)).toEqual({ok: true});
    const mismatch = verifyMode(EVENT_MODE, 5);
    expect(mismatch.ok).toBe(false);
    expect(mismatch.error).toMatch(/模式回读为 5，预期 9/);
    expect(normalizeMode(5)).toBe(5);
    expect(normalizeMode(5.5)).toBeNull();
    expect(normalizeMode(256)).toBeNull();
    expect(normalizeMode('5')).toBeNull();
    expect(normalizeMode(null)).toBeNull();
  });
});

interface FakeRing {
  writes: number[];
  mode: number;
  events: string[];
  io: {readMode: () => Promise<number>; writeMode: (mode: number) => Promise<void>};
}

function fakeRing(
  initial: number,
  options: {failRead?: boolean; writeLandsOn?: number; failWriteAt?: number} = {},
): FakeRing {
  let failedOnce = false;
  const ring: FakeRing = {
    writes: [],
    mode: initial,
    events: [],
    io: {
      readMode: async () => {
        ring.events.push('read');
        if (options.failRead) throw new Error('GATT 读取失败');
        return ring.mode;
      },
      writeMode: async (mode: number) => {
        ring.events.push(`write:${mode}`);
        if (
          !failedOnce &&
          options.failWriteAt !== undefined &&
          ring.writes.length === options.failWriteAt
        ) {
          failedOnce = true;
          throw new Error('GATT 写入失败');
        }
        ring.writes.push(mode);
        ring.mode = options.writeLandsOn ?? mode;
      },
    },
  };
  return ring;
}

describe('restore flow', () => {
  it('refuses to write anything when no original mode was recorded', async () => {
    const ring = fakeRing(EVENT_MODE);
    const outcome = await restoreStoredMode(ring.io, null);
    expect(outcome.ok).toBe(false);
    expect(outcome.writes).toEqual([]);
    expect(ring.writes).toEqual([]);
    expect(ring.mode).toBe(EVENT_MODE);
    expect(outcome.error).toMatch(/没有保存过原模式/);
  });

  it('restores a recorded original mode and verifies the read-back', async () => {
    const ring = fakeRing(EVENT_MODE);
    const outcome = await restoreStoredMode(ring.io, 3);
    expect(outcome).toEqual({ok: true, writes: [3], target: 3, current: 3});
    expect(ring.mode).toBe(3);
  });

  it('restores 0 only when 0 was the recorded original', async () => {
    const ring = fakeRing(EVENT_MODE);
    const outcome = await restoreStoredMode(ring.io, 0);
    expect(outcome.ok).toBe(true);
    expect(ring.writes).toEqual([0]);
    expect(ring.mode).toBe(0);
  });

  it('leaves a foreign mode untouched and reports success', async () => {
    const ring = fakeRing(4);
    const outcome = await restoreStoredMode(ring.io, 3);
    expect(outcome.ok).toBe(true);
    expect(ring.writes).toEqual([]);
    expect(outcome.target).toBe(4);
  });

  it('reports a read-back mismatch instead of claiming success', async () => {
    const ring = fakeRing(EVENT_MODE, {writeLandsOn: 5});
    const outcome = await restoreStoredMode(ring.io, 3);
    expect(outcome.ok).toBe(false);
    expect(outcome.writes).toEqual([3]);
    expect(outcome.current).toBe(5);
    expect(outcome.error).toMatch(/模式回读为 5，预期 3/);
  });

  it('stops before writing when the current mode cannot be read', async () => {
    const ring = fakeRing(EVENT_MODE, {failRead: true});
    const outcome = await restoreStoredMode(ring.io, 3);
    expect(outcome.ok).toBe(false);
    expect(ring.writes).toEqual([]);
    expect(outcome.error).toMatch(/读取当前模式失败/);
  });
});

describe('windows gesture injection gate', () => {
  const base = {
    preview: false,
    busy: false,
    ready: true,
    enabled: true,
    editing: false,
    shortcut: PAGE_UP,
  };

  it('injects only when ready, enabled, idle, not editing and preview is off', () => {
    expect(decideGesture(base)).toEqual({kind: 'inject', shortcut: PAGE_UP});
  });

  it('never injects when custom gestures are not enabled or are out of sync', () => {
    expect(decideGesture({...base, enabled: false})).toEqual({
      kind: 'skip',
      reason: '未启用自定义手势，不注入',
    });
    expect(decideGesture({...base, enabled: false, preview: true})).toEqual({
      kind: 'skip',
      reason: '未启用自定义手势，不注入',
    });
  });

  it('never injects while preview is on or an input is focused', () => {
    expect(decideGesture({...base, preview: true})).toEqual({
      kind: 'preview',
      shortcut: PAGE_UP,
      reason: '预览开启',
    });
    expect(decideGesture({...base, editing: true})).toEqual({
      kind: 'skip',
      reason: '正在编辑配置，本次手势已忽略',
    });
    expect(decideGesture({...base, preview: true, editing: true})).toEqual({
      kind: 'preview',
      shortcut: PAGE_UP,
      reason: '预览开启，编辑中',
    });
  });

  it('never injects while busy or disconnected', () => {
    expect(decideGesture({...base, busy: true})).toEqual({
      kind: 'skip',
      reason: '正在执行模式操作，本次手势已忽略',
    });
    expect(decideGesture({...base, ready: false})).toEqual({
      kind: 'skip',
      reason: '戒指未连接就绪',
    });
  });

  it('reports unbound gestures instead of sending anything', () => {
    expect(decideGesture({...base, shortcut: null})).toEqual({
      kind: 'skip',
      reason: '未绑定快捷键',
    });
    expect(decideGesture({...base, shortcut: null, preview: true})).toEqual({
      kind: 'preview',
      shortcut: null,
      reason: '未绑定快捷键',
    });
  });

  it('renders a log line that names the gesture and the shortcut', () => {
    expect(gestureLogLine('SWIPE_UP', '上滑', {kind: 'inject', shortcut: PAGE_UP})).toBe(
      '执行 上滑（SWIPE_UP）→ 发送 PageUp',
    );
    expect(
      gestureLogLine('SWIPE_DOWN', '下滑', {
        kind: 'preview',
        shortcut: null,
        reason: '未绑定快捷键',
      }),
    ).toBe('预览识别到 下滑（SWIPE_DOWN）：未绑定快捷键，未注入');
    expect(
      gestureLogLine('SINGLE_TAP', '单击', {kind: 'skip', reason: '戒指未连接就绪'}),
    ).toBe('识别到 单击（SINGLE_TAP），但戒指未连接就绪');
  });
});

describe('enable flow', () => {
  it('persists the original mode before the first write', async () => {
    const ring = fakeRing(5);
    const order: string[] = [];
    const outcome = await enterEventMode(ring.io, null, {
      persistOriginal: async original => {
        order.push(`persist:${original}`);
        ring.events.push(`persist:${original}`);
      },
    });
    expect(outcome).toMatchObject({ok: true, original: 5, verified: 9, persisted: true});
    expect(ring.writes).toEqual([0, 9]);
    expect(ring.events).toEqual(['read', 'persist:5', 'write:0', 'write:9', 'read']);
    expect(order).toEqual(['persist:5']);
  });

  it('keeps the persisted original even when a later write fails', async () => {
    const ring = fakeRing(5, {failWriteAt: 1});
    const persisted: (number | null)[] = [];
    const outcome = await enterEventMode(ring.io, null, {
      persistOriginal: async original => {
        persisted.push(original);
      },
    });
    expect(persisted).toEqual([5]);
    expect(outcome.ok).toBe(false);
    expect(outcome.rolledBack).toBe(true);
    // 写 0 成功、写 9 失败，随后回滚到 5。
    expect(ring.writes).toEqual([0, 5]);
    expect(ring.mode).toBe(5);
    expect(outcome.writes).toEqual([0]);
  });

  it('does not write anything when persisting the original fails', async () => {
    const ring = fakeRing(5);
    const outcome = await enterEventMode(ring.io, null, {
      persistOriginal: async () => {
        throw new Error('磁盘写入失败');
      },
    });
    expect(outcome.ok).toBe(false);
    expect(outcome.persisted).toBe(false);
    expect(ring.writes).toEqual([]);
    expect(outcome.error).toMatch(/保存原始模式失败，未写入/);
  });

  it('keeps a recorded original when the current mode is the same', async () => {
    const ring = fakeRing(3);
    const outcome = await enterEventMode(ring.io, 3, {persistOriginal: async () => {}});
    expect(outcome).toMatchObject({ok: true, original: 3, verified: 9});
  });

  it('reports a read-back mismatch and rolls back', async () => {
    const ring = fakeRing(5, {writeLandsOn: 7});
    const outcome = await enterEventMode(ring.io, null, {persistOriginal: async () => {}});
    expect(outcome.ok).toBe(false);
    expect(outcome.rolledBack).toBe(false);
    expect(outcome.error).toMatch(/模式回读为 7，预期 9/);
    expect(outcome.error).toMatch(/回滚失败/);
  });

  it('does not fabricate a rollback target when the original is unknown', async () => {
    const ring = fakeRing(EVENT_MODE);
    const outcome = await enterEventMode(ring.io, null, {persistOriginal: async () => {}});
    expect(outcome.ok).toBe(true);
    expect(outcome.original).toBeNull();
    expect(ring.writes).toEqual([]);
  });
});
