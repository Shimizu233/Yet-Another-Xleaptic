/*
 * Includes an adaptation of xleaptic's GesturePanel preview-only behavior.
 * Upstream license: Apache-2.0; see LICENSE-APACHE and NOTICE.
 * Modification: explicit TypeScript gate for enabled, preview, editing, busy and mode state.
 */
/**
 * 真实手势是否真的注入按键的判定。
 *
 * 预览开启时只识别、只记日志；忙碌（扫描/连接/模式切换/测试倒计时）时一律不注入。
 * 任何一条不满足都不得发送按键 —— 这是本模块存在的唯一理由。
 */
import type {Gesture} from '../../src/core/protocol';
import type {Shortcut} from './keybind';

export interface GestureContext {
  preview: boolean;
  busy: boolean;
  ready: boolean;
  /** 配置里确实启用了自定义手势，且没有和戒指实际模式对不上。 */
  enabled: boolean;
  /** 用户正在编辑配置（输入框聚焦）时强制不注入，避免边改边触发。 */
  editing: boolean;
  shortcut: Shortcut | null;
}

export type GestureDecision =
  | {kind: 'inject'; shortcut: Shortcut}
  | {kind: 'preview'; shortcut: Shortcut | null; reason: string}
  | {kind: 'skip'; reason: string};

export function decideGesture(context: GestureContext): GestureDecision {
  if (!context.ready) return {kind: 'skip', reason: '戒指未连接就绪'};
  if (!context.enabled) return {kind: 'skip', reason: '未启用自定义手势，不注入'};
  if (context.busy) return {kind: 'skip', reason: '正在执行模式操作，本次手势已忽略'};
  if (context.editing && !context.preview) {
    return {kind: 'skip', reason: '正在编辑配置，本次手势已忽略'};
  }
  if (!context.shortcut) {
    if (context.preview) return {kind: 'preview', shortcut: null, reason: '未绑定快捷键'};
    return {kind: 'skip', reason: '未绑定快捷键'};
  }
  if (context.preview) {
    const reason = context.editing ? '预览开启，编辑中' : '预览开启';
    return {kind: 'preview', shortcut: context.shortcut, reason};
  }
  return {kind: 'inject', shortcut: context.shortcut};
}

export function gestureLogLine(
  gesture: Gesture,
  label: string,
  decision: GestureDecision,
): string {
  switch (decision.kind) {
    case 'inject':
      return `执行 ${label}（${gesture}）→ 发送 ${decision.shortcut.label}`;
    case 'preview':
      return `预览识别到 ${label}（${gesture}）：${decision.reason}，未注入`;
    case 'skip':
      return `识别到 ${label}（${gesture}），但${decision.reason}`;
  }
}
