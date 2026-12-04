/*
 * Adapted from xleaptic's desktop/src/keyboard.rs shortcut grammar.
 * Upstream license: Apache-2.0; see LICENSE-APACHE and NOTICE.
 * Modification: strict TypeScript parser, normalized labels and JSON-safe numeric output.
 */
/**
 * 桌面快捷键文本解析：把 "Ctrl+Alt+PageUp" 这类文本解析成 Windows 虚拟键码。
 *
 * 纯函数，不依赖 Electron / Node / DOM，因此主进程与渲染进程共用同一份实现，
 * 也直接由 __tests__/windows-keybind.test.ts 覆盖。
 *
 * 输出结构 {key, modifiers, label} 与原生助手 `send` 命令的字段一一对应：
 * key 是主键虚拟键码，modifiers 是按 Ctrl → Alt → Shift 固定顺序排列的修饰键码。
 */

export type ModifierName = 'Ctrl' | 'Alt' | 'Shift';

/** 修饰键的规范顺序；label 与 modifiers 数组都按它排序。 */
export const MODIFIER_ORDER: readonly ModifierName[] = ['Ctrl', 'Alt', 'Shift'];

/** Windows 虚拟键码：Ctrl=VK_CONTROL，Alt=VK_MENU，Shift=VK_SHIFT。 */
export const MODIFIER_KEYS: Record<ModifierName, number> = {
  Ctrl: 0x11,
  Alt: 0x12,
  Shift: 0x10,
};

export interface Shortcut {
  key: number;
  modifiers: number[];
  label: string;
}

export type ShortcutResult =
  | {ok: true; shortcut: Shortcut | null}
  | {ok: false; error: string};

const MODIFIER_ALIASES: Record<string, ModifierName> = {
  ctrl: 'Ctrl',
  control: 'Ctrl',
  alt: 'Alt',
  option: 'Alt',
  opt: 'Alt',
  shift: 'Shift',
};

const FORBIDDEN_TOKENS = new Set([
  'win',
  'windows',
  'cmd',
  'command',
  'meta',
  'super',
  'lwin',
  'rwin',
  'os',
  'apple',
]);

interface KeyDefinition {
  key: number;
  label: string;
}

function buildKeyTable(): Record<string, KeyDefinition> {
  const table: Record<string, KeyDefinition> = {};
  const add = (names: readonly string[], key: number, label: string): void => {
    for (const name of names) table[name] = {key, label};
  };

  add(['pageup', 'pgup', 'prior'], 0x21, 'PageUp');
  add(['pagedown', 'pgdn', 'next'], 0x22, 'PageDown');
  add(['up', 'arrowup'], 0x26, 'Up');
  add(['down', 'arrowdown'], 0x28, 'Down');
  add(['left', 'arrowleft'], 0x25, 'Left');
  add(['right', 'arrowright'], 0x27, 'Right');
  add(['home'], 0x24, 'Home');
  add(['end'], 0x23, 'End');
  add(['insert', 'ins'], 0x2d, 'Insert');
  add(['delete', 'del'], 0x2e, 'Delete');
  add(['space', 'spacebar'], 0x20, 'Space');
  add(['enter', 'return'], 0x0d, 'Enter');
  add(['esc', 'escape'], 0x1b, 'Esc');
  add(['tab'], 0x09, 'Tab');
  add(['backspace', 'bs'], 0x08, 'Backspace');
  for (let index = 0; index < 26; index += 1) {
    const letter = String.fromCharCode(97 + index);
    add([letter], 0x41 + index, letter.toUpperCase());
  }
  for (let digit = 0; digit < 10; digit += 1) {
    add([String(digit)], 0x30 + digit, String(digit));
  }
  for (let index = 1; index <= 24; index += 1) {
    add([`f${index}`], 0x70 + index - 1, `F${index}`);
  }
  return table;
}

const KEY_TABLE = buildKeyTable();

/** 空串表示不绑定。失败时返回可直接显示给用户的中文原因。 */
export function parseShortcut(input: string): ShortcutResult {
  if (typeof input !== 'string') return {ok: false, error: '快捷键必须是文本'};
  const text = input.trim();
  if (text === '') return {ok: true, shortcut: null};

  const parts = text.split('+').map(part => part.trim());
  if (parts.some(part => part === '')) {
    return {ok: false, error: `快捷键格式无效：${input}`};
  }

  const modifiers: ModifierName[] = [];
  for (let index = 0; index < parts.length - 1; index += 1) {
    const token = parts[index].toLowerCase();
    if (FORBIDDEN_TOKENS.has(token)) {
      return {ok: false, error: '不支持 Win/Cmd 作为修饰键'};
    }
    const modifier = MODIFIER_ALIASES[token];
    if (!modifier) {
      return {ok: false, error: `未知修饰键：${parts[index]}`};
    }
    if (modifiers.includes(modifier)) {
      return {ok: false, error: `修饰键重复：${modifier}`};
    }
    modifiers.push(modifier);
  }

  const mainToken = parts[parts.length - 1];
  const mainLower = mainToken.toLowerCase();
  if (FORBIDDEN_TOKENS.has(mainLower)) {
    return {ok: false, error: '不支持 Win/Cmd 键'};
  }
  if (MODIFIER_ALIASES[mainLower]) {
    return {ok: false, error: '缺少主键，组合键必须以非修饰键结尾'};
  }
  const definition = KEY_TABLE[mainLower];
  if (!definition) {
    return {ok: false, error: `不支持的按键：${mainToken}`};
  }

  const ordered = MODIFIER_ORDER.filter(name => modifiers.includes(name));
  return {
    ok: true,
    shortcut: {
      key: definition.key,
      modifiers: ordered.map(name => MODIFIER_KEYS[name]),
      label: [...ordered, definition.label].join('+'),
    },
  };
}

/** 规范化显示文本；未绑定时返回空串。 */
export function formatShortcut(shortcut: Shortcut | null): string {
  return shortcut ? shortcut.label : '';
}
