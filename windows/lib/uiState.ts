/** 主进程推给渲染进程的只读快照结构（两端共用，避免字段漂移）。 */
import type {Gesture} from '../../src/core/protocol';
import type {ConnectionState} from '../../src/native/events';

export type LogLevel = 'info' | 'warn' | 'error';

export interface LogEntry {
  id: number;
  time: string;
  level: LogLevel;
  message: string;
}

export interface DeviceRow {
  address: string;
  name: string;
  rssi: number;
  addressType: 'Public' | 'Random' | null;
  hasCommandService: boolean;
}

export interface BindingRow {
  gesture: Gesture;
  label: string;
  text: string;
  normalized: string;
  error: string | null;
}

export interface UiSnapshot {
  native: {exePath: string; exists: boolean; running: boolean; fatal: string | null};
  connection: {state: ConnectionState; detail: string; address: string | null};
  devices: DeviceRow[];
  address: string;
  busy: boolean;
  editing: boolean;
  countdown: number | null;
  mode: number | null;
  /** 配置与戒指实际模式不一致时为 true；此时一定不会注入按键。 */
  modeMismatch: boolean;
  prefs: {previousMode: number | null; customEnabled: boolean; preview: boolean};
  bindings: BindingRow[];
  configError: string | null;
  log: LogEntry[];
}
