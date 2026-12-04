/*
 * Windows 桌面配置（windows/lib/config.ts）：默认值、逐戒指字段、失败关闭。
 */
import {Gestures} from '../src/core/protocol';
import {
  DEFAULT_BINDING_TEXT,
  defaultRingPrefs,
  emptyWindowsConfig,
  getRingPrefs,
  parseWindowsConfig,
  resolveBindings,
  serializeWindowsConfig,
  updateRingPrefs,
} from '../windows/lib/config';

const ADDRESS = 'AA:BB:CC:DD:EE:FF';

function validConfig(): Record<string, unknown> {
  return {
    version: 1,
    lastAddress: ADDRESS,
    rings: {
      [ADDRESS]: {
        previousMode: 3,
        customEnabled: true,
        preview: false,
        bindings: {SWIPE_UP: 'Ctrl+PageUp', SWIPE_DOWN: 'PageDown', SINGLE_TAP: ''},
      },
    },
  };
}

describe('windows config', () => {
  it('defaults to preview on with PageUp/PageDown bindings', () => {
    const prefs = defaultRingPrefs();
    expect(prefs.preview).toBe(true);
    expect(prefs.customEnabled).toBe(false);
    expect(prefs.previousMode).toBeNull();
    expect(prefs.bindings).toEqual({SWIPE_UP: 'PageUp', SWIPE_DOWN: 'PageDown'});
    expect(DEFAULT_BINDING_TEXT.SWIPE_UP).toBe('PageUp');

    const empty = emptyWindowsConfig();
    expect(empty.version).toBe(1);
    expect(empty.rings).toEqual({});
    expect(getRingPrefs(empty, ADDRESS)).toEqual(defaultRingPrefs());
  });

  it('round-trips a valid document and normalises binding labels', () => {
    const loaded = parseWindowsConfig(JSON.stringify(validConfig()));
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;
    expect(loaded.config.lastAddress).toBe(ADDRESS);
    const prefs = loaded.config.rings[ADDRESS];
    expect(prefs.previousMode).toBe(3);
    expect(prefs.customEnabled).toBe(true);
    expect(prefs.preview).toBe(false);
    expect(prefs.bindings).toEqual({
      SWIPE_UP: 'Ctrl+PageUp',
      SWIPE_DOWN: 'PageDown',
      SINGLE_TAP: '',
    });

    const again = parseWindowsConfig(serializeWindowsConfig(loaded.config));
    expect(again.ok).toBe(true);
    if (again.ok) expect(again.config).toEqual(loaded.config);
  });

  it('fills default bindings when the file omits them', () => {
    const raw = {version: 1, rings: {[ADDRESS]: {preview: true}}};
    const loaded = parseWindowsConfig(JSON.stringify(raw));
    expect(loaded.ok).toBe(true);
    if (loaded.ok) {
      expect(loaded.config.rings[ADDRESS].bindings).toEqual({
        SWIPE_UP: 'PageUp',
        SWIPE_DOWN: 'PageDown',
      });
    }
  });

  it('fails closed on unknown versions and malformed documents', () => {
    for (const raw of [
      'not json',
      '[]',
      'null',
      JSON.stringify({version: 2, rings: {}}),
      JSON.stringify({version: '1', rings: {}}),
      JSON.stringify({version: 1, rings: []}),
      JSON.stringify({version: 1, lastAddress: 5}),
    ]) {
      const loaded = parseWindowsConfig(raw);
      expect(loaded.ok).toBe(false);
    }
    const versionError = parseWindowsConfig(JSON.stringify({version: 2}));
    if (!versionError.ok) expect(versionError.error).toMatch(/不支持的配置版本/);
  });

  it('fails closed on illegal ring fields and shortcuts', () => {
    const cases: Record<string, unknown>[] = [
      {version: 1, rings: {[ADDRESS]: {previousMode: 300}}},
      {version: 1, rings: {[ADDRESS]: {previousMode: 1.5}}},
      {version: 1, rings: {[ADDRESS]: {customEnabled: 'yes'}}},
      {version: 1, rings: {[ADDRESS]: {preview: 'no'}}},
      {version: 1, rings: {[ADDRESS]: {bindings: []}}},
      {version: 1, rings: {[ADDRESS]: {bindings: {SWIPE_UP: 5}}}},
      {version: 1, rings: {[ADDRESS]: {bindings: {SWIPE_LEFT: 'PageUp'}}}},
      {version: 1, rings: {[ADDRESS]: {bindings: {SWIPE_UP: 'Win+PageUp'}}}},
      {version: 1, rings: {[ADDRESS]: {bindings: {SWIPE_UP: 'Ctrl+Shift'}}}},
      {version: 1, rings: {'': {preview: true}}},
    ];
    for (const raw of cases) {
      const loaded = parseWindowsConfig(JSON.stringify(raw));
      expect(loaded.ok).toBe(false);
    }
  });

  it('accepts only the six known gestures as binding keys', () => {
    expect(Gestures).toHaveLength(6);
    const raw = validConfig();
    const rings = raw.rings as Record<string, {bindings: Record<string, string>}>;
    rings[ADDRESS].bindings.SWIPE_LEFT = 'PageUp';
    expect(parseWindowsConfig(JSON.stringify(raw)).ok).toBe(false);
  });

  it('updates one ring without mutating the previous object', () => {
    const base = emptyWindowsConfig();
    const next = updateRingPrefs(base, ADDRESS, {preview: false, previousMode: 7});
    expect(base.rings).toEqual({});
    expect(next.lastAddress).toBe(ADDRESS);
    expect(next.rings[ADDRESS]).toMatchObject({preview: false, previousMode: 7});
    expect(next.rings[ADDRESS].bindings).toEqual({
      SWIPE_UP: 'PageUp',
      SWIPE_DOWN: 'PageDown',
    });
    const third = updateRingPrefs(next, ADDRESS, {customEnabled: true});
    expect(third.rings[ADDRESS]).toMatchObject({
      preview: false,
      previousMode: 7,
      customEnabled: true,
    });
  });

  it('resolves bindings and reports the entries that cannot be parsed', () => {
    const prefs = defaultRingPrefs();
    prefs.bindings = {
      SWIPE_UP: 'Ctrl+PageUp',
      SWIPE_DOWN: '',
      LONG_PRESS: 'Win+A',
    };
    const resolution = resolveBindings(prefs);
    expect(resolution.bindings).toEqual({
      SWIPE_UP: {key: 0x21, modifiers: [0x11], label: 'Ctrl+PageUp'},
    });
    expect(resolution.invalid).toHaveLength(1);
    expect(resolution.invalid[0].gesture).toBe('LONG_PRESS');
    expect(resolution.invalid[0].error).toMatch(/Win\/Cmd/);
  });
});
