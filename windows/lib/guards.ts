/**
 * 连接状态上的操作闸门（主进程与渲染进程共用同一份判断）。
 *
 * 为什么要专门挡：
 * - 重复 `connect` 会在 CONNECTING 期间再发一条，原生侧会重建连接；
 * - 已连接时 `stopScan` 会让原生发一个 IDLE 事件，界面会把仍在连接的状态当成未连接；
 * - 已连接时再扫描同样无意义。
 */
import type {ConnectionState} from '../../src/native/events';

export function canScan(state: ConnectionState): boolean {
  return state === 'IDLE' || state === 'SCANNING';
}

export function canStopScan(state: ConnectionState): boolean {
  return state === 'SCANNING';
}

export function canConnect(state: ConnectionState): boolean {
  return state === 'IDLE' || state === 'SCANNING';
}

/** 给用户看的拒绝原因；状态合法时返回 null。 */
export function explainConnectBlock(state: ConnectionState): string | null {
  if (state === 'READY') return '已经连接；请先断开';
  if (state === 'CONNECTING') return '正在连接另一枚戒指，请稍候';
  return null;
}

export function explainScanBlock(state: ConnectionState): string | null {
  if (state === 'READY') return '请先断开当前戒指再扫描';
  if (state === 'CONNECTING') return '正在连接，请稍候再扫描';
  return null;
}

export function explainStopScanBlock(state: ConnectionState): string | null {
  if (state !== 'SCANNING') return '当前没有正在进行的扫描';
  return null;
}
