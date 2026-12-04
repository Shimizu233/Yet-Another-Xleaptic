/** Anonymous advertisements are omitted; a later named packet can still add the device. */
export function hasDisplayableDeviceName(name: string | null | undefined): name is string {
  return typeof name === 'string' && name.trim().length > 0;
}
