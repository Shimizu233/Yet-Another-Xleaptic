import {hasDisplayableDeviceName} from '../src/core/devices';

describe('Bluetooth device discovery', () => {
  it('omits missing, empty and whitespace-only device names', () => {
    expect(hasDisplayableDeviceName(null)).toBe(false);
    expect(hasDisplayableDeviceName(undefined)).toBe(false);
    expect(hasDisplayableDeviceName('')).toBe(false);
    expect(hasDisplayableDeviceName(' \t\r\n')).toBe(false);
  });

  it('keeps named devices without rewriting their display name', () => {
    expect(hasDisplayableDeviceName('Leaptic')).toBe(true);
    expect(hasDisplayableDeviceName('  Leaptic  ')).toBe(true);
  });
});
