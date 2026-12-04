/** 主进程 / preload 共用的窄 IPC 通道名；渲染进程拿不到任意通道。 */
export const CHANNELS = {
  state: 'yax:state',
  getState: 'yax:get-state',
  scan: 'yax:scan',
  stopScan: 'yax:stop-scan',
  connect: 'yax:connect',
  disconnect: 'yax:disconnect',
  preview: 'yax:set-preview',
  custom: 'yax:set-custom',
  binding: 'yax:set-binding',
  resetBindings: 'yax:reset-bindings',
  manualTest: 'yax:manual-test',
  editing: 'yax:set-editing',
  restartNative: 'yax:restart-native',
  clearLog: 'yax:clear-log',
} as const;

export interface ActionResult {
  ok: boolean;
  error?: string;
  label?: string;
}
