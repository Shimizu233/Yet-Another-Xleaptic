import {emptyConfig, parseConfig} from '../src/core/config';

describe('persisted control configuration', () => {
  it('keeps screen-edge coordinates at zero', () => {
    const config = emptyConfig();
    config.lastAddress = 'AA:BB';
    config.rings['AA:BB'] = {
      customEnabled: true,
      previousMode: 4,
      bindings: {SINGLE_TAP: {action: 'TAP', argument: '', label: '', x: 0, y: 0}},
    };
    const parsed = parseConfig(JSON.stringify(config));
    expect(parsed.lastAddress).toBe('AA:BB');
    expect(parsed.rings['AA:BB'].bindings.SINGLE_TAP?.x).toBe(0);
    expect(parsed.rings['AA:BB'].bindings.SINGLE_TAP?.y).toBe(0);
  });

  it('fails closed for corrupt configuration', () => {
    expect(parseConfig('{broken')).toEqual(emptyConfig());
  });

  it('does not guess at unknown configuration versions', () => {
    expect(parseConfig('{"version":2,"rings":{}}')).toEqual(emptyConfig());
  });
});
