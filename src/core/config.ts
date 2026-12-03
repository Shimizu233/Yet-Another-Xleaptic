import {Actions, ActionType, emptyBinding, Gesture, Gestures} from './protocol';
import type {ActionBinding} from './protocol';

export interface RingConfig {
  customEnabled: boolean;
  previousMode: number | null;
  bindings: Partial<Record<Gesture, ActionBinding>>;
}

export interface PersistedConfig {
  version: 1;
  lastAddress: string;
  rings: Record<string, RingConfig>;
}

export const emptyConfig = (): PersistedConfig => ({version: 1, lastAddress: '', rings: {}});

export const defaultRingConfig = (): RingConfig => ({
  customEnabled: false,
  previousMode: null,
  bindings: {},
});

function validAction(value: unknown): value is ActionType {
  return typeof value === 'string' && (Actions as readonly string[]).includes(value);
}

export function parseConfig(raw: string): PersistedConfig {
  try {
    const parsed = JSON.parse(raw) as {
      version?: unknown;
      lastAddress?: unknown;
      rings?: Record<string, Partial<RingConfig>>;
    };
    if (parsed.version !== 1) return emptyConfig();
    const result = emptyConfig();
    result.lastAddress = typeof parsed.lastAddress === 'string' ? parsed.lastAddress : '';
    for (const [address, ring] of Object.entries(parsed.rings ?? {})) {
      const clean = defaultRingConfig();
      clean.customEnabled = ring.customEnabled === true;
      clean.previousMode =
        typeof ring.previousMode === 'number' && ring.previousMode >= 0 && ring.previousMode <= 255
          ? ring.previousMode
          : null;
      for (const gesture of Gestures) {
        const binding = ring.bindings?.[gesture];
        if (!binding || !validAction(binding.action)) continue;
        const x = typeof binding.x === 'number' && Number.isFinite(binding.x) ? binding.x : 50;
        const y = typeof binding.y === 'number' && Number.isFinite(binding.y) ? binding.y : 50;
        clean.bindings[gesture] = {
          ...emptyBinding(),
          ...binding,
          x: Math.max(0, Math.min(100, Math.round(x))),
          y: Math.max(0, Math.min(100, Math.round(y))),
        };
      }
      result.rings[address] = clean;
    }
    return result;
  } catch {
    return emptyConfig();
  }
}
