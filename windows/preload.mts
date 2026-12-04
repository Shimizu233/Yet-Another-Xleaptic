/*
 * 窄 IPC 桥：渲染进程只能调用这里列出的操作，拿不到 ipcRenderer、fs 或任意通道。
 * contextIsolation=true + sandbox=true 时 preload 只能用 electron 模块。
 */
import {contextBridge, ipcRenderer, type IpcRendererEvent} from 'electron';
import {CHANNELS, type ActionResult} from './lib/channels';
import type {UiSnapshot} from './lib/uiState';

const api = {
  getState: (): Promise<UiSnapshot> => ipcRenderer.invoke(CHANNELS.getState),
  scan: (): Promise<ActionResult> => ipcRenderer.invoke(CHANNELS.scan),
  stopScan: (): Promise<ActionResult> => ipcRenderer.invoke(CHANNELS.stopScan),
  connect: (address: string): Promise<ActionResult> => ipcRenderer.invoke(CHANNELS.connect, address),
  disconnect: (): Promise<ActionResult> => ipcRenderer.invoke(CHANNELS.disconnect),
  setPreview: (enabled: boolean): Promise<ActionResult> =>
    ipcRenderer.invoke(CHANNELS.preview, enabled),
  setCustom: (enabled: boolean): Promise<ActionResult> => ipcRenderer.invoke(CHANNELS.custom, enabled),
  setBinding: (gesture: string, text: string): Promise<ActionResult> =>
    ipcRenderer.invoke(CHANNELS.binding, {gesture, text}),
  resetBindings: (): Promise<ActionResult> => ipcRenderer.invoke(CHANNELS.resetBindings),
  manualTest: (gesture: string): Promise<ActionResult> =>
    ipcRenderer.invoke(CHANNELS.manualTest, gesture),
  setEditing: (value: boolean): Promise<ActionResult> =>
    ipcRenderer.invoke(CHANNELS.editing, value),
  restartNative: (): Promise<ActionResult> => ipcRenderer.invoke(CHANNELS.restartNative),
  clearLog: (): Promise<ActionResult> => ipcRenderer.invoke(CHANNELS.clearLog),
  subscribe: (handler: (snapshot: UiSnapshot) => void): (() => void) => {
    const listener = (_event: IpcRendererEvent, snapshot: UiSnapshot): void => handler(snapshot);
    ipcRenderer.on(CHANNELS.state, listener);
    return () => {
      ipcRenderer.removeListener(CHANNELS.state, listener);
    };
  },
};

contextBridge.exposeInMainWorld('yax', api);
