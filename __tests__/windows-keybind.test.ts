/*
 * Windows 桌面快捷键解析（windows/lib/keybind.ts）的纯文本契约。
 * 覆盖：空串不绑定、修饰键固定顺序、主键表、Win/Cmd 与重复修饰键拒绝。
 */
import {formatShortcut, parseShortcut} from '../windows/lib/keybind';

describe('windows shortcut parsing', () => {
  it('treats empty text as unbound', () => {
    expect(parseShortcut('')).toEqual({ok: true, shortcut: null});
    expect(parseShortcut('   ')).toEqual({ok: true, shortcut: null});
    expect(formatShortcut(null)).toBe('');
  });

  it('parses a bare main key', () => {
    expect(parseShortcut('PageUp')).toEqual({
      ok: true,
      shortcut: {key: 0x21, modifiers: [], label: 'PageUp'},
    });
    expect(parseShortcut('pagedown')).toEqual({
      ok: true,
      shortcut: {key: 0x22, modifiers: [], label: 'PageDown'},
    });
  });

  it('normalises modifier order regardless of input order', () => {
    const parsed = parseShortcut('shift+ctrl+alt+PageUp');
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.shortcut).toEqual({
      key: 0x21,
      modifiers: [0x11, 0x12, 0x10],
      label: 'Ctrl+Alt+Shift+PageUp',
    });
    expect(parseShortcut('ctrl + a')).toEqual({
      ok: true,
      shortcut: {key: 0x41, modifiers: [0x11], label: 'Ctrl+A'},
    });
    expect(parseShortcut('Alt+Shift+F12')).toEqual({
      ok: true,
      shortcut: {key: 0x7b, modifiers: [0x12, 0x10], label: 'Alt+Shift+F12'},
    });
  });

  it('maps every supported main key to its virtual key code', () => {
    const cases: [string, number, string][] = [
      ['PageUp', 0x21, 'PageUp'],
      ['PageDown', 0x22, 'PageDown'],
      ['Up', 0x26, 'Up'],
      ['Down', 0x28, 'Down'],
      ['Left', 0x25, 'Left'],
      ['Right', 0x27, 'Right'],
      ['Home', 0x24, 'Home'],
      ['End', 0x23, 'End'],
      ['Insert', 0x2d, 'Insert'],
      ['Delete', 0x2e, 'Delete'],
      ['Space', 0x20, 'Space'],
      ['Enter', 0x0d, 'Enter'],
      ['Esc', 0x1b, 'Esc'],
      ['Tab', 0x09, 'Tab'],
      ['Backspace', 0x08, 'Backspace'],
      ['A', 0x41, 'A'],
      ['z', 0x5a, 'Z'],
      ['0', 0x30, '0'],
      ['9', 0x39, '9'],
      ['F1', 0x70, 'F1'],
      ['F24', 0x87, 'F24'],
    ];
    for (const [input, key, label] of cases) {
      expect(parseShortcut(input)).toEqual({ok: true, shortcut: {key, modifiers: [], label}});
    }
    for (const alias of ['pgup', 'prior']) {
      expect(parseShortcut(alias)).toEqual({
        ok: true,
        shortcut: {key: 0x21, modifiers: [], label: 'PageUp'},
      });
    }
    for (const alias of ['esc', 'escape']) {
      expect(parseShortcut(alias)).toEqual({
        ok: true,
        shortcut: {key: 0x1b, modifiers: [], label: 'Esc'},
      });
    }
  });

  it('refuses Win/Cmd modifiers', () => {
    for (const text of ['Win+A', 'cmd+A', 'Meta+Shift+A', 'Super+A', 'LWin+A']) {
      const parsed = parseShortcut(text);
      expect(parsed.ok).toBe(false);
      if (!parsed.ok) expect(parsed.error).toMatch(/Win\/Cmd/);
    }
  });

  it('refuses duplicate modifiers, missing main key and unknown keys', () => {
    const duplicate = parseShortcut('Ctrl+Control+A');
    expect(duplicate.ok).toBe(false);
    if (!duplicate.ok) expect(duplicate.error).toMatch(/修饰键重复/);

    const missing = parseShortcut('Ctrl+Shift');
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.error).toMatch(/缺少主键/);

    const unknown = parseShortcut('Ctrl+Foo');
    expect(unknown.ok).toBe(false);
    if (!unknown.ok) expect(unknown.error).toMatch(/不支持的按键/);

    const tooBig = parseShortcut('F25');
    expect(tooBig.ok).toBe(false);

    const empty = parseShortcut('Ctrl++A');
    expect(empty.ok).toBe(false);
    if (!empty.ok) expect(empty.error).toMatch(/格式无效/);

    const badModifier = parseShortcut('a+b');
    expect(badModifier.ok).toBe(false);
    if (!badModifier.ok) expect(badModifier.error).toMatch(/未知修饰键/);
  });
});
