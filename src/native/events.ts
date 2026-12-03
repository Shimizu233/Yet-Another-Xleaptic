import type {Gesture} from '../core/protocol';

export type ConnectionState = 'IDLE' | 'SCANNING' | 'CONNECTING' | 'READY';

export interface DeviceItem {
  address: string;
  name: string;
  rssi: number | null;
  source: string;
}

export type RingEvent =
  | {type: 'state'; state: ConnectionState; detail: string; address?: string}
  | {type: 'device'; device: DeviceItem}
  | {type: 'notification'; serial: boolean; data: string; monotonicMs: number}
  | {type: 'writeResult'; requestId: number; success: boolean; detail: string}
  | {type: 'log'; level: string; message: string}
  | {type: 'accessibility'; enabled: boolean}
  | {type: 'actionResult'; gesture?: Gesture; message: string};
