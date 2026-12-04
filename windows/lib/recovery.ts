/*
 * Contains adaptations of xleaptic's RingClient mode recovery behavior.
 * Upstream license: Apache-2.0; see LICENSE-APACHE and NOTICE.
 * Modification: testable TypeScript workflow with pre-write persistence and rollback evidence.
 */
/**
 * 断开/退出前的模式恢复流程（可测试的纯逻辑）。
 *
 * 重要约束：只有在配置里确实记录过 original 时才允许写回。没有记录时（例如
 * 上次在别的客户端里开的、或者配置损坏）必须失败关闭 —— 不写、不报成功、不清配置。
 */
import {planEnableMode, planRestoreMode, verifyMode, type ModeIo} from './mode';

export interface RestoreOutcome {
  ok: boolean;
  /** 实际写入过的模式序列，用于日志与测试断言。 */
  writes: number[];
  target: number | null;
  /** 最后一次读到的模式（读失败时为 null）。 */
  current: number | null;
  error?: string;
}

export interface EnableOptions {
  /**
   * 在任何写入之前持久化"原始模式"。抛错即中止启用，不写、不清记录。
   * 先落盘是为了进程崩溃/断电时也不会丢掉 original。
   */
  persistOriginal: (original: number | null) => Promise<void>;
}

export interface EnableOutcome {
  ok: boolean;
  /** 本次记录下来的原始模式（可能为 null，表示无法确定）。 */
  original: number | null;
  /** 实际写入过的模式序列。 */
  writes: number[];
  /** 最后一次读到的模式。 */
  verified: number | null;
  /** persistOriginal 是否成功执行过。 */
  persisted: boolean;
  /** 失败后是否成功回滚到 original（只有真正回读确认才算）。 */
  rolledBack: boolean;
  error?: string;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * 启用 EVENT_MODE 的完整流程：读当前模式 → **先落盘 original** → 按需写 0/9 → 回读校验。
 * 失败时尽力回滚到 original，并把"是否回滚成功"如实报告给调用方。
 */
export async function enterEventMode(
  io: ModeIo,
  storedPrevious: number | null,
  options: EnableOptions,
): Promise<EnableOutcome> {
  let current: number;
  try {
    current = await io.readMode();
  } catch (error) {
    return {
      ok: false,
      original: storedPrevious,
      writes: [],
      verified: null,
      persisted: false,
      rolledBack: false,
      error: `读取当前模式失败：${describe(error)}`,
    };
  }

  const plan = planEnableMode(current, storedPrevious);
  try {
    await options.persistOriginal(plan.original);
  } catch (error) {
    return {
      ok: false,
      original: plan.original,
      writes: [],
      verified: current,
      persisted: false,
      rolledBack: false,
      error: `保存原始模式失败，未写入任何模式：${describe(error)}`,
    };
  }

  const writes: number[] = [];
  let verified: number = current;
  try {
    for (const mode of plan.writes) {
      await io.writeMode(mode);
      writes.push(mode);
    }
    verified = await io.readMode();
    const check = verifyMode(plan.target, verified);
    if (!check.ok) throw new Error(check.error);
    return {
      ok: true,
      original: plan.original,
      writes,
      verified,
      persisted: true,
      rolledBack: false,
    };
  } catch (error) {
    const message = describe(error);
    if (plan.original === null) {
      return {
        ok: false,
        original: null,
        writes,
        verified,
        persisted: true,
        rolledBack: false,
        error: `${message}；没有可回滚的原模式，请用原客户端恢复`,
      };
    }
    try {
      await io.writeMode(plan.original);
      const restored = await io.readMode();
      if (restored !== plan.original) {
        throw new Error(`回滚回读为 ${restored}，预期 ${plan.original}`);
      }
      return {
        ok: false,
        original: plan.original,
        writes,
        verified: restored,
        persisted: true,
        rolledBack: true,
        error: message,
      };
    } catch (rollbackError) {
      return {
        ok: false,
        original: plan.original,
        writes,
        verified,
        persisted: true,
        rolledBack: false,
        error: `${message}；回滚失败：${describe(rollbackError)}`,
      };
    }
  }
}

export async function restoreStoredMode(
  io: ModeIo,
  storedPrevious: number | null,
): Promise<RestoreOutcome> {
  let current: number;
  try {
    current = await io.readMode();
  } catch (error) {
    return {
      ok: false,
      writes: [],
      target: null,
      current: null,
      error: `读取当前模式失败：${describe(error)}`,
    };
  }

  const plan = planRestoreMode(current, storedPrevious);
  if (plan.error) {
    return {ok: false, writes: [], target: null, current, error: plan.error};
  }

  const writes: number[] = [];
  try {
    for (const mode of plan.writes) {
      await io.writeMode(mode);
      writes.push(mode);
    }
    if (plan.writes.length > 0) {
      const verified = await io.readMode();
      const check = verifyMode(plan.target, verified);
      if (!check.ok) {
        return {ok: false, writes, target: plan.target, current: verified, error: check.error};
      }
      current = verified;
    }
  } catch (error) {
    return {ok: false, writes, target: plan.target, current, error: describe(error)};
  }

  return {ok: true, writes, target: plan.target, current};
}
