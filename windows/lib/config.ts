/**
 * Windows 原型的内存配置结构 + 严格解析/序列化。
 *
 * 逐戒指保存 previousMode / customEnabled / preview / bindings。文件位于
 * Electron 的 userData 目录（见主进程），这里只做纯数据校验：
 * - 版本号未知 → 失败关闭，绝不猜字段含义；
 * - 结构或字段类型非法 → 失败关闭；
 * - 快捷键文本本身非法 → 同样视为配置损坏（保存路径不会写出非法文本，
 *   只有手工改文件才会出现），由调用方决定是否备份原文件后回退默认值。
 */
import {Gesture, Gestures} from '../../src/core/protocol';
import {parseShortcut, Shortcut} from './keybind';

export const CONFIG_VERSION = 1;
export const CONFIG_FILE_NAME = 'windows-config.json';

export interface WindowsRingPrefs {
  previousMode: number | null;
  customEnabled: boolean;
  /** true = 只识别不注入（默认，安全态）。 */
  preview: boolean;
  /** 原始快捷键文本；空串表示该手势不绑定。 */
  bindings: Partial<Record<Gesture, string>>;
}

export interface WindowsConfig {
  version: typeof CONFIG_VERSION;
  lastAddress: string;
  rings: Record<string, WindowsRingPrefs>;
}

/** 默认绑定：上滑 PageUp、下滑 PageDown，其余不绑定。 */
export const DEFAULT_BINDING_TEXT: Partial<Record<Gesture, string>> = {
  SWIPE_UP: 'PageUp',
  SWIPE_DOWN: 'PageDown',
};

export function defaultRingPrefs(): WindowsRingPrefs {
  return {
    previousMode: null,
    customEnabled: false,
    preview: true,
    bindings: {...DEFAULT_BINDING_TEXT},
  };
}

export function emptyWindowsConfig(): WindowsConfig {
  return {version: CONFIG_VERSION, lastAddress: '', rings: {}};
}

export type ConfigLoadResult =
  | {ok: true; config: WindowsConfig}
  | {ok: false; error: string};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isGesture(value: string): value is Gesture {
  return (Gestures as readonly string[]).includes(value);
}

function validMode(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 255;
}

function parseRingPrefs(address: string, raw: unknown): WindowsRingPrefs | string {
  if (!isPlainObject(raw)) return `戒指 ${address} 的配置不是对象`;
  const prefs = defaultRingPrefs();

  if (raw.previousMode !== undefined && raw.previousMode !== null) {
    if (!validMode(raw.previousMode)) {
      return `戒指 ${address} 的 previousMode 必须是 0–255 的整数或 null`;
    }
    prefs.previousMode = raw.previousMode;
  }
  if (raw.customEnabled !== undefined) {
    if (typeof raw.customEnabled !== 'boolean') {
      return `戒指 ${address} 的 customEnabled 必须是布尔值`;
    }
    prefs.customEnabled = raw.customEnabled;
  }
  if (raw.preview !== undefined) {
    if (typeof raw.preview !== 'boolean') {
      return `戒指 ${address} 的 preview 必须是布尔值`;
    }
    prefs.preview = raw.preview;
  }
  if (raw.bindings !== undefined) {
    if (!isPlainObject(raw.bindings)) return `戒指 ${address} 的 bindings 必须是对象`;
    prefs.bindings = {};
    for (const [gesture, text] of Object.entries(raw.bindings)) {
      if (!isGesture(gesture)) return `戒指 ${address} 存在未知手势：${gesture}`;
      if (typeof text !== 'string') {
        return `戒指 ${address} 的 ${gesture} 绑定必须是文本`;
      }
      const parsed = parseShortcut(text);
      if (!parsed.ok) {
        return `戒指 ${address} 的 ${gesture} 快捷键无效：${parsed.error}`;
      }
      prefs.bindings[gesture] = parsed.shortcut ? parsed.shortcut.label : '';
    }
  }
  return prefs;
}

export function parseWindowsConfig(raw: string): ConfigLoadResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {ok: false, error: '配置文件不是有效的 JSON'};
  }
  if (!isPlainObject(parsed)) return {ok: false, error: '配置文件根节点必须是对象'};
  if (parsed.version !== CONFIG_VERSION) {
    return {
      ok: false,
      error: `不支持的配置版本：${String(parsed.version)}（只接受 ${CONFIG_VERSION}）`,
    };
  }
  const config = emptyWindowsConfig();
  if (parsed.lastAddress !== undefined) {
    if (typeof parsed.lastAddress !== 'string') {
      return {ok: false, error: 'lastAddress 必须是文本'};
    }
    config.lastAddress = parsed.lastAddress;
  }
  if (parsed.rings !== undefined) {
    if (!isPlainObject(parsed.rings)) return {ok: false, error: 'rings 必须是对象'};
    for (const [address, ring] of Object.entries(parsed.rings)) {
      if (address.trim() === '') return {ok: false, error: 'rings 存在空地址'};
      const prefs = parseRingPrefs(address, ring);
      if (typeof prefs === 'string') return {ok: false, error: prefs};
      config.rings[address] = prefs;
    }
  }
  return {ok: true, config};
}

export function serializeWindowsConfig(config: WindowsConfig): string {
  return `${JSON.stringify(config, null, 2)}\n`;
}

export function getRingPrefs(config: WindowsConfig, address: string): WindowsRingPrefs {
  return config.rings[address] ?? defaultRingPrefs();
}

/** 不可变更新：地址不存在时以默认值补齐，方便 UI 直接改单个字段。 */
export function updateRingPrefs(
  config: WindowsConfig,
  address: string,
  patch: Partial<WindowsRingPrefs>,
): WindowsConfig {
  const current = getRingPrefs(config, address);
  return {
    ...config,
    lastAddress: address,
    rings: {...config.rings, [address]: {...current, ...patch}},
  };
}

export interface BindingResolution {
  bindings: Partial<Record<Gesture, Shortcut>>;
  invalid: {gesture: Gesture; text: string; error: string}[];
}

/**
 * 把文本绑定解析成可直接发送的快捷键。
 * 加载后的配置理论上已经校验过；这里再兜一次并保留告警，避免手工改坏的条目静默生效。
 */
export function resolveBindings(prefs: WindowsRingPrefs): BindingResolution {
  const bindings: Partial<Record<Gesture, Shortcut>> = {};
  const invalid: BindingResolution['invalid'] = [];
  for (const gesture of Gestures) {
    const text = prefs.bindings[gesture];
    if (typeof text !== 'string' || text.trim() === '') continue;
    const parsed = parseShortcut(text);
    if (parsed.ok && parsed.shortcut) {
      bindings[gesture] = parsed.shortcut;
    } else if (!parsed.ok) {
      invalid.push({gesture, text, error: parsed.error});
    }
  }
  return {bindings, invalid};
}
