/*
 * Contains adaptations of xleaptic's touch-mode switching behavior.
 * Upstream license: Apache-2.0; see LICENSE-APACHE and NOTICE.
 * Modification: pure TypeScript planning with fail-closed unknown-mode recovery.
 */
/**
 * 手势模式（EVENT_MODE = 9）切换的纯决策逻辑。
 *
 * 只负责"该写什么、写几次、写完之后回读该等于几"，真正的 GATT 写入与回读由
 * windows/lib/ringSession.ts 执行。这样这些边界条件可以被单元测试穷举。
 */
import {EVENT_MODE} from '../../src/core/protocol';

/** 模式读写的抽象，便于把恢复/启用流程放进单元测试。 */
export interface ModeIo {
  readMode(): Promise<number>;
  writeMode(mode: number): Promise<void>;
}

export interface ModePlan {
  /** 需要恢复到的原始模式；未能确定时为 null。 */
  original: number | null;
  /** 期望写入完成后回读得到的模式。 */
  target: number;
  /** 按顺序需要写入的模式值。 */
  writes: number[];
  /** true 表示无需写入（已经处于目标状态，或这枚戒指的状态不应被覆盖）。 */
  skipped: boolean;
  /** 非空表示不能安全地自动处理：调用方必须中止，且不得清除配置里的启用状态。 */
  error: string | null;
  note: string;
}

export interface ModeCheck {
  ok: boolean;
  error?: string;
}

function validMode(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 255;
}

/** previousMode 只接受 0–255 的整数，其余一律视为"未知"。 */
export function normalizeMode(value: unknown): number | null {
  return validMode(value) ? value : null;
}

/**
 * 启用自定义手势：记录原始模式，必要时先写 0 再写 9。
 *
 * 先写 0 是上游协议要求的过渡态：直接从其他模式跳到事件模式时戒指可能不响应，
 * 已经是 0 或 9 时则省掉多余写入。
 */
export function planEnableMode(current: number, storedPrevious: number | null): ModePlan {
  // EVENT_MODE/0 can be our own incomplete handoff, so their saved original remains valid.
  // A different concrete mode was selected by another client and must replace the stale saved one.
  const original = storedPrevious !== null &&
    (current === EVENT_MODE || current === 0 || current === storedPrevious)
    ? storedPrevious
    : current === EVENT_MODE
      ? null
      : current;
  if (current === EVENT_MODE) {
    return {
      original,
      target: EVENT_MODE,
      writes: [],
      skipped: true,
      error: null,
      note: '戒指已处于事件模式',
    };
  }
  return {
    original,
    target: EVENT_MODE,
    writes: current === 0 ? [EVENT_MODE] : [0, EVENT_MODE],
    skipped: false,
    error: null,
    note: `模式 ${current} → ${EVENT_MODE}`,
  };
}

/**
 * 关闭自定义手势：尽量恢复原模式。
 *
 * 如果当前模式既不是事件模式也不是 0，说明别的程序已经改过模式，此时不覆盖它。
 */
export function planRestoreMode(current: number, storedPrevious: number | null): ModePlan {
  const original = storedPrevious ?? current;
  if (storedPrevious === null) {
    if (current === EVENT_MODE) {
      // 没有记录过原模式却检测到事件模式：猜一个 0 写回去可能覆盖用户的真实配置。
      // 失败关闭：不写入、不报告成功、不清理启用状态。
      return {
        original: null,
        target: current,
        writes: [],
        skipped: false,
        error: '没有保存过原模式，本次不写入任何模式；请用原客户端（xleaptic）把戒指手势模式改回去',
        note: '未保存原模式，拒绝猜测写入',
      };
    }
    return {
      original,
      target: current,
      writes: [],
      skipped: true,
      error: null,
      note: `当前模式 ${current} 不是事件模式，无需恢复`,
    };
  }
  if (current !== EVENT_MODE && current !== 0) {
    return {
      original,
      target: current,
      writes: [],
      skipped: true,
      error: null,
      note: `当前模式 ${current} 由其他程序设置，保留不覆盖`,
    };
  }
  if (current === storedPrevious) {
    return {
      original,
      target: storedPrevious,
      writes: [],
      skipped: true,
      error: null,
      note: `已处于记录的模式 ${storedPrevious}`,
    };
  }
  return {
    original,
    target: storedPrevious,
    writes: [storedPrevious],
    skipped: false,
    error: null,
    note: `模式 ${current} → ${storedPrevious}`,
  };
}

/** 回读校验：不一致就给出可读的错误文本。 */
export function verifyMode(expected: number, actual: number): ModeCheck {
  if (expected !== actual) {
    return {ok: false, error: `模式回读为 ${actual}，预期 ${expected}`};
  }
  return {ok: true};
}
