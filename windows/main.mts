/*
 * YAXleaptic Windows 桌面原型 —— Electron 主进程。
 *
 * 职责边界：
 * - 只通过 preload 暴露的窄 IPC 与渲染进程通信（contextIsolation + sandbox，无 nodeIntegration）；
 * - 通过 stdin/stdout JSON-lines 驱动 windows/native 的 C# 助手（扫描、连接、GATT 写、按键注入）；
 * - 模式切换、配置持久化、手势注入闸门都在这里，渲染进程只负责显示。
 *
 * 安全默认值：preview 默认 true（只识别不注入），编辑配置时不注入，忙碌时不注入。
 */
import {app, BrowserWindow, dialog, ipcMain, session as electronSession, type MessageBoxOptions} from 'electron';
import {spawn, type ChildProcess} from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import {hasDisplayableDeviceName} from '../src/core/devices';
import {EVENT_MODE, GestureLabels, Gestures} from '../src/core/protocol';
import type {Gesture} from '../src/core/protocol';
import type {ConnectionState} from '../src/native/events';
import {decideGesture, gestureLogLine} from './lib/actions';
import {
  NativeBridge,
  type JsonObject,
  type NativeCommandName,
  type NativeEvent,
} from './lib/bridge';
import {CHANNELS, type ActionResult} from './lib/channels';
import {
  CONFIG_FILE_NAME,
  DEFAULT_BINDING_TEXT,
  emptyWindowsConfig,
  getRingPrefs,
  parseWindowsConfig,
  resolveBindings,
  serializeWindowsConfig,
  updateRingPrefs,
  type WindowsConfig,
} from './lib/config';
import {parseShortcut, type Shortcut} from './lib/keybind';
import {
  canConnect,
  canScan,
  canStopScan,
  explainConnectBlock,
  explainScanBlock,
  explainStopScanBlock,
} from './lib/guards';
import {normalizeMode, type ModeIo} from './lib/mode';
import {enterEventMode, restoreStoredMode} from './lib/recovery';
import {RingSession} from './lib/ringSession';
import type {DeviceRow, LogEntry, LogLevel, UiSnapshot} from './lib/uiState';

const APP_TITLE = 'YAXleaptic Windows';
const NATIVE_EXE_RELATIVE = path.join(
  'native',
  'bin',
  'Release',
  'net8.0-windows10.0.19041.0',
  'YAXleaptic.Native.exe',
);
const SCAN_DURATION_MS = 15000;
const COUNTDOWN_SECONDS = 3;
const MAX_LOG_ENTRIES = 300;
const COMMAND_TIMEOUT_MS = 6000;
const MODE_TIMEOUT_MS = 4000;

// 必须在任何 app.getPath('userData') 之前确定名字，否则会落到默认的 %APPDATA%\Electron。
app.setName('yet-another-xleaptic');

let win: BrowserWindow | null = null;
let child: ChildProcess | null = null;
let bridge: NativeBridge | null = null;
let ring: RingSession | null = null;
let nativeFatal: string | null = null;

let config: WindowsConfig = emptyWindowsConfig();
let configPath = '';
let configError: string | null = null;
let lastKnownMode: number | null = null;

let connection: {state: ConnectionState; detail: string; address: string | null} = {
  state: 'IDLE',
  detail: '',
  address: null,
};
const devices = new Map<string, DeviceRow>();
let busy = false;
let editing = false;
let countdown: number | null = null;
/** 配置说已启用、但设备模式对不上时置位；置位期间一律不注入。 */
let modeMismatch = false;

const logEntries: LogEntry[] = [];
let logSequence = 0;
let pushTimer: ReturnType<typeof setTimeout> | null = null;

function describe(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

function log(message: string, level: LogLevel = 'info'): void {
  logSequence += 1;
  logEntries.push({
    id: logSequence,
    time: new Date().toLocaleTimeString('zh-CN', {hour12: false}),
    level,
    message,
  });
  if (process.env.YAX_DEBUG === '1') {
    console.log(`[yax:${level}] ${message}`);
  }
  if (logEntries.length > MAX_LOG_ENTRIES) {
    logEntries.splice(0, logEntries.length - MAX_LOG_ENTRIES);
  }
  pushState();
}

function fail(error: string): ActionResult {
  log(error, 'error');
  return {ok: false, error};
}

function activeAddress(): string {
  return connection.address ?? config.lastAddress ?? '';
}

function currentPrefs() {
  const address = activeAddress();
  return address ? getRingPrefs(config, address) : getRingPrefs(config, '');
}

function snapshot(): UiSnapshot {
  const prefs = currentPrefs();
  const resolved = resolveBindings(prefs);
  return {
    native: {
      exePath: nativeExePath(),
      exists: existsSync(nativeExePath()),
      running: bridge?.isAlive === true && child !== null,
      fatal: nativeFatal,
    },
    connection: {...connection},
    devices: [...devices.values()].sort((a, b) => b.rssi - a.rssi),
    address: activeAddress(),
    busy,
    editing,
    countdown,
    mode: lastKnownMode,
    modeMismatch,
    prefs: {
      previousMode: normalizeMode(prefs.previousMode),
      customEnabled: prefs.customEnabled,
      preview: prefs.preview,
    },
    bindings: Gestures.map(gesture => {
      const text = prefs.bindings[gesture] ?? '';
      const parsed = parseShortcut(text);
      const invalid = resolved.invalid.find(item => item.gesture === gesture);
      return {
        gesture,
        label: GestureLabels[gesture],
        text,
        normalized: parsed.ok && parsed.shortcut ? parsed.shortcut.label : '',
        error: invalid ? invalid.error : parsed.ok ? null : parsed.error,
      };
    }),
    configError,
    log: [...logEntries],
  };
}

function pushState(): void {
  if (pushTimer) return;
  pushTimer = setTimeout(() => {
    pushTimer = null;
    if (!win || win.isDestroyed()) return;
    win.webContents.send(CHANNELS.state, snapshot());
  }, 30);
}

function nativeExePath(): string {
  const override = process.env.YAX_NATIVE_EXE;
  if (override && override.trim() !== '') return override.trim();
  if (app.isPackaged) {
    return path.join(process.resourcesPath, 'native', 'YAXleaptic.Native.exe');
  }
  return path.join(__dirname, '..', NATIVE_EXE_RELATIVE);
}

// ---------------------------------------------------------------- 配置持久化

function loadConfig(): void {
  configPath = path.join(app.getPath('userData'), CONFIG_FILE_NAME);
  config = emptyWindowsConfig();
  configError = null;
  if (!existsSync(configPath)) return;
  let raw: string;
  try {
    raw = readFileSync(configPath, 'utf8');
  } catch (error) {
    configError = `无法读取配置文件 ${configPath}：${describe(error)}；本次使用默认值（预览开启）`;
    log(configError, 'error');
    return;
  }
  const loaded = parseWindowsConfig(raw);
  if (loaded.ok) {
    config = loaded.config;
    log(`已载入配置：${configPath}`);
    return;
  }
  const backupPath = `${configPath}.invalid-${Date.now()}.json`;
  try {
    copyFileSync(configPath, backupPath);
  } catch {
    // 备份失败不阻塞启动，只是错误提示里不再给出备份名。
  }
  configError = `配置文件校验失败：${loaded.error}；已回退默认值（预览开启、未启用自定义手势）`;
  log(configError, 'error');
  if (existsSync(backupPath)) log(`原文件已备份到 ${backupPath}`, 'warn');
}

function saveConfig(): ActionResult {
  try {
    mkdirSync(path.dirname(configPath), {recursive: true});
    const tempPath = `${configPath}.tmp`;
    writeFileSync(tempPath, serializeWindowsConfig(config), 'utf8');
    renameSync(tempPath, configPath);
    configError = null;
    return {ok: true};
  } catch (error) {
    const message = `保存配置失败：${describe(error)}`;
    log(message, 'error');
    return {ok: false, error: message};
  }
}

// ---------------------------------------------------------------- 原生助手

function writeFrame(dataBase64: string): Promise<void> {
  if (!bridge) return Promise.reject(new Error('原生助手未运行'));
  return bridge.request('write', {data: dataBase64}, COMMAND_TIMEOUT_MS).then(() => undefined);
}

function handleNativeEvent(event: NativeEvent): void {
  switch (event.event) {
    case 'state': {
      const previous = connection.state;
      const previousDetail = connection.detail;
      connection = {
        state: event.state,
        detail: event.detail,
        address: event.address ?? connection.address,
      };
      ring?.setReady(event.state === 'READY');
      if (event.state !== 'READY') {
        // A reading from an earlier connection is not evidence about the next one.
        lastKnownMode = null;
        modeMismatch = true;
      }
      if (event.state !== previous) {
        if (event.state === 'READY') {
          const address = connection.address ?? '';
          if (address) {
            config = updateRingPrefs(config, address, {});
            saveConfig();
          }
          log(`戒指已连接${address ? `：${address}` : ''}`);
          void refreshMode();
        }
        // 扫描结束同样是 IDLE：这里不能清设备列表，否则用户刚扫到的设备会立刻消失。
      }
      // An adapter failure can finish as IDLE without ever entering SCANNING. Detail changes
      // still need a visible log even when the coarse state itself did not change.
      if (event.detail && (event.state !== previous || event.detail !== previousDetail)) {
        log(event.detail, event.state === 'IDLE' ? 'warn' : 'info');
      }
      pushState();
      return;
    }
    case 'device': {
      const {address, name} = event.device;
      if (!hasDisplayableDeviceName(name)) return;
      devices.set(address, {
        address,
        name,
        rssi: event.device.rssi,
        addressType: event.device.addressType,
        hasCommandService: event.device.hasCommandService,
      });
      pushState();
      return;
    }
    case 'notification':
      ring?.handleNotification(event.data, event.monotonicMs);
      return;
    case 'log':
      log(`原生助手：${event.message}`);
      return;
  }
}

function startNative(): void {
  if (child) return;
  nativeFatal = null;
  const exePath = nativeExePath();
  if (!existsSync(exePath)) {
    log(
      `原生助手不存在：${exePath}。请先执行 pnpm windows:build（需要 windows/native 的 .NET 工程）`,
      'error',
    );
    pushState();
    return;
  }

  const proc = spawn(exePath, [], {stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true});
  child = proc;
  const session = new RingSession(
    {write: writeFrame},
    {
      onGesture: handleGesture,
      onLog: message => log(message, 'warn'),
    },
  );
  ring = session;
  const nativeBridge = new NativeBridge({
    transport: {
      send: line => {
        if (!proc.stdin || proc.stdin.destroyed) throw new Error('原生助手 stdin 已关闭');
        proc.stdin.write(line);
      },
      dispose: () => {
        proc.kill();
      },
    },
    onEvent: handleNativeEvent,
    onLog: message => log(message, 'warn'),
    onFatal: error => {
      nativeFatal = error.message;
      log(`原生助手异常：${error.message}`, 'error');
    },
  });
  bridge = nativeBridge;

  proc.stdout?.setEncoding('utf8');
  proc.stdout?.on('data', (chunk: string) => nativeBridge.handleData(chunk));
  proc.stderr?.setEncoding('utf8');
  proc.stderr?.on('data', (chunk: string) => {
    const text = chunk.trim();
    if (text) log(`原生助手 stderr：${text}`, 'warn');
  });
  proc.stdin?.on('error', error => {
    if (child !== proc) return;
    const reason = `原生助手输入管道失败：${describe(error)}`;
    nativeFatal = reason;
    nativeBridge.handleExit(reason);
    session.dispose();
    try {
      proc.kill();
    } catch {
      // The process may already have exited; its exit handler performs the remaining cleanup.
    }
  });
  proc.on('error', error => {
    if (child !== proc) return;
    nativeFatal = describe(error);
    log(`无法启动原生助手：${describe(error)}`, 'error');
    nativeBridge.handleExit(`无法启动原生助手：${describe(error)}`);
    session.dispose();
    ring = null;
    bridge = null;
    child = null;
    pushState();
  });
  proc.on('exit', (code, signal) => {
    // 旧进程的退出事件不能清掉重启后的新进程状态。
    if (child !== proc) return;
    const reason = `原生助手已退出（code=${code ?? 'null'}${signal ? `, signal=${signal}` : ''}）`;
    nativeBridge.handleExit(reason);
    session.dispose();
    ring = null;
    bridge = null;
    child = null;
    connection = {state: 'IDLE', detail: reason, address: connection.address};
    lastKnownMode = null;
    devices.clear();
    log(reason, 'error');
    pushState();
  });

  log(`原生助手已启动：${exePath}`);
  void bridge
    .request('ping', {}, 3000)
    .then(data => log(`原生助手自检通过（inputSize=${String(data?.inputSize ?? 0)}）`))
    .catch(error => log(`原生助手自检失败：${describe(error)}`, 'warn'));
  pushState();
}

/** 关掉当前助手：先让等待中的请求失败，再真正结束进程（旧进程的 exit 回调会被 child 检查忽略）。 */
function stopNative(reason = '原生助手已关闭'): void {
  const proc = child;
  const currentBridge = bridge;
  const currentRing = ring;
  child = null;
  bridge = null;
  ring = null;
  currentRing?.dispose();
  currentBridge?.handleExit(reason, {fatal: false});
  if (!proc) return;
  try {
    proc.stdin?.end();
  } catch {
    // stdin 可能已关闭。
  }
  try {
    proc.kill();
  } catch {
    // 进程可能已退出。
  }
}

async function restartNative(): Promise<ActionResult> {
  if (busy) return fail('正在执行其他操作，请稍后再试');
  // 重启会丢连接，必须先尝试把戒指恢复回原模式；失败就中止，留给用户重试。
  const restored = await restoreBeforeLeaving('重启原生助手前');
  if (!restored) {
    return {
      ok: false,
      error: '戒指模式未能恢复，已中止重启；请保持连接后重试，或手动关闭自定义手势',
    };
  }
  stopNative();
  startNative();
  return {ok: true};
}

// ---------------------------------------------------------------- 命令封装

const delay = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms);
    promise.then(
      value => {
        clearTimeout(timer);
        resolve(value);
      },
      error => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

async function request(
  command: NativeCommandName,
  params: JsonObject,
  timeoutMs = COMMAND_TIMEOUT_MS,
): Promise<void> {
  if (!bridge) throw new Error('原生助手未运行');
  await bridge.request(command, params, timeoutMs);
}

async function refreshMode(): Promise<void> {
  if (!ring?.isReady || busy) return;
  busy = true;
  // Until this read succeeds, persisted customEnabled=true is not permission to inject.
  modeMismatch = true;
  lastKnownMode = null;
  pushState();
  try {
    const mode = await withTimeout(ring.readMode(MODE_TIMEOUT_MS), MODE_TIMEOUT_MS + 1000, '读取当前模式超时');
    lastKnownMode = mode;
    log(`当前戒指手势模式：${mode}${mode === EVENT_MODE ? '（事件模式）' : ''}`);
    reconcileMode(mode);
  } catch (error) {
    lastKnownMode = null;
    modeMismatch = true;
    log(`读取当前模式失败：${describe(error)}；模式未核实，已禁止真实手势注入`, 'error');
  } finally {
    busy = false;
    pushState();
  }
}

/** 不盲信配置：配置说已启用但设备不在事件模式时，立刻禁止注入并显著提示。 */
function reconcileMode(mode: number): void {
  const prefs = currentPrefs();
  modeMismatch = false;
  if (prefs.customEnabled && mode !== EVENT_MODE) {
    modeMismatch = true;
    void notifyCritical(
      `配置记录为"已启用自定义手势"，但戒指当前模式是 ${mode}（预期 ${EVENT_MODE}）。\n\n` +
        `已临时禁止按键注入，避免在未知状态下按键。请重新勾选"启用自定义手势"重新写入，` +
        `或用原客户端（xleaptic）恢复模式。`,
    );
    return;
  }
  if (!prefs.customEnabled && mode === EVENT_MODE) {
    log(
      `注意：戒指当前处于事件模式 ${EVENT_MODE}，但配置未标记启用；不会注入任何按键。` +
        `如需恢复请用原客户端，或重新勾选启用后再关闭。`,
      'warn',
    );
    return;
  }
}

// ---------------------------------------------------------------- 手势注入

function handleGesture(gesture: Gesture): void {
  const prefs = currentPrefs();
  const shortcut = resolveBindings(prefs).bindings[gesture] ?? null;
  const decision = decideGesture({
    preview: prefs.preview,
    busy,
    ready: ring?.isReady === true,
    enabled: prefs.customEnabled && !modeMismatch,
    editing,
    shortcut,
  });
  log(gestureLogLine(gesture, GestureLabels[gesture], decision));
  if (decision.kind === 'inject') {
    void sendShortcut(decision.shortcut, `手势 ${GestureLabels[gesture]}`).catch(error => {
      log(`发送按键失败：${describe(error)}`, 'error');
    });
  }
}

async function sendShortcut(shortcut: Shortcut, why: string): Promise<void> {
  await request(
    'send',
    {key: shortcut.key, modifiers: shortcut.modifiers, ownerPid: process.pid},
    3000,
  );
  log(`${why} → 已发送 ${shortcut.label}`);
}

// ---------------------------------------------------------------- 模式切换

async function notifyCritical(message: string): Promise<void> {
  log(message, 'error');
  try {
    const options: MessageBoxOptions = {
      type: 'error',
      title: '需要人工确认',
      message: '戒指模式恢复失败',
      detail: message,
      buttons: ['知道了'],
      defaultId: 0,
      noLink: true,
    };
    if (win && !win.isDestroyed()) {
      await dialog.showMessageBox(win, options);
    } else {
      await dialog.showMessageBox(options);
    }
  } catch {
    // 对话框失败时至少保留日志。
  }
}

/** 给恢复流程用的读写通道：每一次 GATT 往返都加一层墙钟超时。 */
function modeIo(session: RingSession): ModeIo {
  return {
    readMode: () =>
      withTimeout(session.readMode(MODE_TIMEOUT_MS), MODE_TIMEOUT_MS + 1000, '读取模式超时'),
    writeMode: (mode: number) =>
      withTimeout(session.writeMode(mode, MODE_TIMEOUT_MS), MODE_TIMEOUT_MS + 1000, '写入模式超时'),
  };
}

async function enableCustomMode(address: string): Promise<ActionResult> {
  const prefs = getRingPrefs(config, address);
  const previousBeforeAttempt = prefs.previousMode;
  busy = true;
  pushState();
  try {
    const outcome = await enterEventMode(modeIo(ring!), prefs.previousMode, {
      persistOriginal: async original => {
        // 关键：original 必须在第一次写 0/9 之前落盘，崩溃也不会丢。
        config = updateRingPrefs(config, address, {previousMode: normalizeMode(original)});
        const saved = saveConfig();
        if (!saved.ok) throw new Error(saved.error ?? '保存配置失败');
        log(`启用前已记录原始模式：${original ?? '未知（无法确定）'}`);
      },
    });
    if (outcome.verified !== null) lastKnownMode = outcome.verified;

    if (outcome.ok) {
      modeMismatch = false;
      config = updateRingPrefs(config, address, {
        customEnabled: true,
        previousMode: outcome.original,
      });
      const saved = saveConfig();
      if (!saved.ok) log(saved.error ?? '保存配置失败', 'error');
      log(
        `已进入事件模式 ${outcome.verified}（回读确认），原始模式 ${outcome.original ?? '未知'}`,
        'warn',
      );
      return {ok: true};
    }

    if (!outcome.persisted) {
      // 还没来得及写任何模式，把内存里可能已改动的 previousMode 退回原值。
      config = updateRingPrefs(config, address, {previousMode: previousBeforeAttempt});
      saveConfig();
    } else if (outcome.rolledBack) {
      // 回滚已回读确认，等于本次从未启用：清掉记录，避免下次用陈旧 original。
      config = updateRingPrefs(config, address, {customEnabled: false, previousMode: null});
      saveConfig();
      log('已回滚到原模式，并清除本次记录的原始模式', 'warn');
    }
    log(`启用自定义手势失败：${outcome.error ?? '未知原因'}`, 'error');
    if (!outcome.rolledBack) {
      await notifyCritical(
        `进入事件模式失败：${outcome.error ?? '未知原因'}\n\n` +
          `戒指可能停在过渡模式或仍是事件模式。请重试；必要时用原客户端恢复。`,
      );
    }
    return {ok: false, error: outcome.error ?? '启用自定义手势失败'};
  } finally {
    busy = false;
    pushState();
  }
}

async function disableCustomMode(address: string): Promise<ActionResult> {
  const prefs = getRingPrefs(config, address);
  busy = true;
  pushState();
  try {
    const outcome = await restoreStoredMode(modeIo(ring!), prefs.previousMode);
    if (outcome.current !== null) lastKnownMode = outcome.current;
    log(
      outcome.writes.length > 0
        ? `关闭自定义手势：写入 ${outcome.writes.join(' → ')}`
        : '关闭自定义手势：无需写入',
    );
    if (!outcome.ok) {
      await notifyCritical(
        `关闭自定义手势失败：${outcome.error ?? '未知原因'}\n\n` +
          `配置仍标记为"已启用"，以免与实际状态不符。请保持连接后重试；` +
          `如果戒指已经不在事件模式，可以先断开再连接。`,
      );
      return {ok: false, error: outcome.error ?? '关闭自定义手势失败'};
    }
    // 恢复成功即清空 previousMode：下次启用必须重新读取并记录，绝不复用陈旧值。
    config = updateRingPrefs(config, address, {customEnabled: false, previousMode: null});
    modeMismatch = false;
    saveConfig();
    log(`已关闭自定义手势，当前模式 ${outcome.current ?? '未知'}`);
    return {ok: true};
  } catch (error) {
    const message = describe(error);
    await notifyCritical(
      `关闭自定义手势失败：${message}\n\n` +
        `配置仍标记为"已启用"，避免与实际状态不符。请保持连接后重试；` +
        `如果戒指已经不在事件模式，可以先断开再连接。`,
    );
    return {ok: false, error: message};
  } finally {
    busy = false;
    pushState();
  }
}

async function setCustomMode(enabled: boolean): Promise<ActionResult> {
  const address = activeAddress();
  if (!address) return fail('尚未选择戒指，请先扫描并连接');
  if (!ring?.isReady) return fail('戒指尚未连接就绪');
  if (busy) return fail('正在执行其他操作，请稍后再试');
  return enabled ? enableCustomMode(address) : disableCustomMode(address);
}

/** 断开/退出前尽力恢复；失败必须显著提示，绝不静默。 */
async function restoreBeforeLeaving(label: string): Promise<boolean> {
  const address = activeAddress();
  if (!address) return true;
  const prefs = getRingPrefs(config, address);
  // 只要"可能开过自定义模式"就要尝试恢复：原模式会在第一次写 0/9 之前落盘，
  // 若随后启用失败/进程崩溃，customEnabled 仍是 false，previousMode 却已经不是 null。
  if (!prefs.customEnabled && prefs.previousMode === null) return true;
  if (!ring?.isReady) {
    const recorded = prefs.previousMode === null ? '未知' : String(prefs.previousMode);
    lastKnownMode = null;
    modeMismatch = true;
    await notifyCritical(
      `${label}：戒指未连接，无法恢复模式（记录的原模式：${recorded}）；请连接后手动处理`,
    );
    return false;
  }
  const activeRing = ring;
  busy = true;
  pushState();
  try {
    const outcome = await restoreStoredMode(modeIo(activeRing), prefs.previousMode);
    if (outcome.current !== null) lastKnownMode = outcome.current;
    log(
      outcome.writes.length > 0
        ? `${label}：写入 ${outcome.writes.join(' → ')}`
        : `${label}：无需写入`,
    );
    if (!outcome.ok) {
      lastKnownMode = null;
      modeMismatch = true;
      await notifyCritical(
        `${label}恢复戒指模式失败：${outcome.error ?? '未知原因'}\n\n` +
          `戒指可能仍处于自定义手势模式（EVENT_MODE=${EVENT_MODE}）。` +
          `请重新连接后关闭自定义手势，或让戒指休眠后重试。`,
      );
      return false;
    }
    config = updateRingPrefs(config, address, {customEnabled: false, previousMode: null});
    modeMismatch = false;
    saveConfig();
    log(`${label}：已恢复模式 ${outcome.target ?? '未知'}`);
    return true;
  } catch (error) {
    lastKnownMode = null;
    modeMismatch = true;
    await notifyCritical(`${label}恢复戒指模式失败：${describe(error)}`);
    return false;
  } finally {
    busy = false;
    pushState();
  }
}

// ---------------------------------------------------------------- 手动测试

async function manualTest(gesture: Gesture): Promise<ActionResult> {
  if (busy) return fail('正在执行其他操作，请稍后再试');
  if (!ring?.isReady) return fail('戒指尚未连接就绪');
  const prefs = currentPrefs();
  const shortcut = resolveBindings(prefs).bindings[gesture] ?? null;
  if (!shortcut) return fail(`${GestureLabels[gesture]} 还没有绑定快捷键`);
  busy = true;
  try {
    for (let remaining = COUNTDOWN_SECONDS; remaining > 0; remaining -= 1) {
      countdown = remaining;
      pushState();
      await delay(1000);
    }
    countdown = null;
    pushState();
    await sendShortcut(shortcut, `手动测试 ${GestureLabels[gesture]}`);
    return {ok: true};
  } catch (error) {
    const message = describe(error);
    log(`手动测试失败：${message}`, 'error');
    return {ok: false, error: message};
  } finally {
    countdown = null;
    busy = false;
    pushState();
  }
}

// ---------------------------------------------------------------- IPC

function asGesture(value: unknown): Gesture | null {
  return typeof value === 'string' && (Gestures as readonly string[]).includes(value)
    ? (value as Gesture)
    : null;
}

function asBoolean(value: unknown): boolean | null {
  return typeof value === 'boolean' ? value : null;
}

function asAddress(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (!/^[0-9A-Fa-f:]{5,32}$/.test(text)) return null;
  return text.toUpperCase();
}

async function scan(): Promise<ActionResult> {
  if (!bridge?.isAlive) return fail('原生助手未运行');
  if (busy) return fail('正在执行其他操作，请稍后再试');
  const blocked = explainScanBlock(connection.state);
  if (blocked) return fail(blocked);
  if (!canScan(connection.state)) return fail('当前状态不能扫描');
  devices.clear();
  pushState();
  try {
    await request('scan', {durationMs: SCAN_DURATION_MS}, 5000);
    log(`开始扫描附近设备（${SCAN_DURATION_MS / 1000} 秒）`);
    return {ok: true};
  } catch (error) {
    return fail(`扫描失败：${describe(error)}`);
  }
}

async function stopScan(): Promise<ActionResult> {
  const blocked = explainStopScanBlock(connection.state);
  if (blocked) return fail(blocked);
  if (!canStopScan(connection.state)) return fail('当前没有正在进行的扫描');
  try {
    await request('stopScan', {}, 3000);
    log('已停止扫描');
    return {ok: true};
  } catch (error) {
    return fail(`停止扫描失败：${describe(error)}`);
  }
}

async function connectRing(address: string): Promise<ActionResult> {
  if (!bridge?.isAlive) return fail('原生助手未运行');
  if (busy) return fail('正在执行其他操作，请稍后再试');
  const blocked = explainConnectBlock(connection.state);
  if (blocked) return fail(blocked);
  if (!canConnect(connection.state)) return fail('当前状态不能连接');
  const device = devices.get(address);
  if (!device) return fail('该设备不在扫描列表中，请重新扫描');
  // 先置 CONNECTING 再发命令：原生会在 ok 之前先发 READY，晚赋值会把 READY 覆盖掉。
  connection = {state: 'CONNECTING', detail: '正在连接', address};
  log(`正在连接 ${device.name}（${address}）`);
  pushState();
  try {
    // 原生 connect 包含设备发现 + 服务/特征订阅，可能接近 10 秒，留足余量。
    await request(
      'connect',
      device.addressType ? {address, addressType: device.addressType} : {address},
      30000,
    );
    return {ok: true};
  } catch (error) {
    if (connection.state === 'CONNECTING' && connection.address === address) {
      connection = {state: 'IDLE', detail: '连接失败', address};
      pushState();
    }
    return fail(`连接失败：${describe(error)}`);
  }
}

async function disconnectRing(): Promise<ActionResult> {
  if (busy) return fail('正在执行其他操作，请稍后再试');
  await restoreBeforeLeaving('断开连接前');
  try {
    await request('disconnect', {}, 4000);
  } catch (error) {
    log(`断开命令返回错误：${describe(error)}`, 'warn');
  }
  ring?.setReady(false);
  connection = {state: 'IDLE', detail: '已断开', address: connection.address};
  devices.clear();
  lastKnownMode = null;
  modeMismatch = false;
  log('已断开连接');
  pushState();
  return {ok: true};
}

function registerIpc(): void {
  ipcMain.handle(CHANNELS.getState, () => snapshot());

  ipcMain.handle(CHANNELS.scan, () => scan());
  ipcMain.handle(CHANNELS.stopScan, () => stopScan());
  ipcMain.handle(CHANNELS.disconnect, () => disconnectRing());
  ipcMain.handle(CHANNELS.restartNative, () => restartNative());

  ipcMain.handle(CHANNELS.connect, (_event, value: unknown) => {
    const address = asAddress(value);
    if (!address) return fail('设备地址无效');
    return connectRing(address);
  });

  ipcMain.handle(CHANNELS.preview, (_event, value: unknown) => {
    const enabled = asBoolean(value);
    if (enabled === null) return fail('参数无效');
    const address = activeAddress();
    if (!address) return fail('尚未选择戒指');
    if (busy) return fail('正在执行其他操作，请稍后再试');
    config = updateRingPrefs(config, address, {preview: enabled});
    const saved = saveConfig();
    if (!saved.ok) return saved;
    log(
      enabled
        ? '预览已开启：只识别手势并写入日志，不发送任何按键'
        : '预览已关闭：真实手势会发送绑定的按键，请先确认目标窗口',
      enabled ? 'info' : 'warn',
    );
    pushState();
    return {ok: true};
  });

  ipcMain.handle(CHANNELS.custom, (_event, value: unknown) => {
    const enabled = asBoolean(value);
    if (enabled === null) return fail('参数无效');
    return setCustomMode(enabled);
  });

  ipcMain.handle(CHANNELS.binding, (_event, payload: unknown) => {
    if (typeof payload !== 'object' || payload === null) return fail('参数无效');
    const {gesture: rawGesture, text} = payload as {gesture?: unknown; text?: unknown};
    const gesture = asGesture(rawGesture);
    if (!gesture) return fail('未知手势');
    if (typeof text !== 'string') return fail('快捷键必须是文本');
    if (text.length > 64) return fail('快捷键文本过长');
    const address = activeAddress();
    if (!address) return fail('尚未选择戒指');
    if (busy) return fail('正在执行其他操作，请稍后再试');
    const parsed = parseShortcut(text);
    if (!parsed.ok) return fail(parsed.error);
    const normalized = parsed.shortcut ? parsed.shortcut.label : '';
    const prefs = getRingPrefs(config, address);
    config = updateRingPrefs(config, address, {
      bindings: {...prefs.bindings, [gesture]: normalized},
    });
    const saved = saveConfig();
    if (!saved.ok) return saved;
    log(
      normalized
        ? `${GestureLabels[gesture]} 绑定为 ${normalized}`
        : `${GestureLabels[gesture]} 已取消绑定`,
    );
    pushState();
    return {ok: true, label: normalized};
  });

  ipcMain.handle(CHANNELS.resetBindings, () => {
    const address = activeAddress();
    if (!address) return fail('尚未选择戒指');
    if (busy) return fail('正在执行其他操作，请稍后再试');
    config = updateRingPrefs(config, address, {bindings: {...DEFAULT_BINDING_TEXT}});
    const saved = saveConfig();
    if (!saved.ok) return saved;
    log('已恢复默认绑定：上滑 PageUp、下滑 PageDown');
    pushState();
    return {ok: true};
  });

  ipcMain.handle(CHANNELS.manualTest, (_event, value: unknown) => {
    const gesture = asGesture(value);
    if (!gesture) return fail('未知手势');
    return manualTest(gesture);
  });

  ipcMain.handle(CHANNELS.editing, (_event, value: unknown) => {
    const next = asBoolean(value);
    if (next === null) return fail('参数无效');
    if (editing !== next) {
      editing = next;
      pushState();
    }
    return {ok: true};
  });

  ipcMain.handle(CHANNELS.clearLog, () => {
    logEntries.length = 0;
    pushState();
    return {ok: true};
  });
}

// ---------------------------------------------------------------- 窗口与生命周期

function createWindow(): void {
  win = new BrowserWindow({
    width: 900,
    height: 820,
    minWidth: 760,
    minHeight: 620,
    backgroundColor: '#141019',
    title: APP_TITLE,
    show: false,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
      preload: path.join(__dirname, 'preload.js'),
    },
  });
  win.setMenuBarVisibility(false);
  win.once('ready-to-show', () => win?.show());
  win.on('close', event => {
    // Keep the window alive while recovery and its native confirmation dialogs are in progress.
    if (allowQuit) return;
    event.preventDefault();
    if (!quitInProgress) void shutdownAndQuit();
  });
  win.on('closed', () => {
    win = null;
  });
  win.webContents.setWindowOpenHandler(() => ({action: 'deny'}));
  win.webContents.on('will-navigate', event => event.preventDefault());
  win.webContents.on('did-finish-load', () => log('界面已加载'));
  win.webContents.on('render-process-gone', (_event, details) => {
    log(`渲染进程异常退出：${details.reason}`, 'error');
  });
  void win.loadFile(path.join(__dirname, 'index.html'));
  if (process.env.YAX_DEVTOOLS === '1') win.webContents.openDevTools({mode: 'detach'});
}

let allowQuit = false;
let quitInProgress = false;

async function shutdownAndQuit(): Promise<void> {
  quitInProgress = true;
  try {
    let restored = false;
    try {
      restored = await restoreBeforeLeaving('退出前');
    } catch (error) {
      await notifyCritical(`退出前恢复流程异常：${describe(error)}`);
    }
    if (!restored) {
      let exitAnyway = false;
      try {
        const options: MessageBoxOptions = {
          type: 'warning',
          title: '原模式尚未恢复',
          message: '戒指模式恢复尚未完成',
          detail: '返回应用可重新连接并重试。只有明确选择“仍要退出”才会保留待恢复记录并退出。',
          buttons: ['返回应用', '仍要退出'],
          defaultId: 0,
          cancelId: 0,
          noLink: true,
        };
        const answer = win && !win.isDestroyed()
          ? await dialog.showMessageBox(win, options)
          : await dialog.showMessageBox(options);
        exitAnyway = answer.response === 1;
      } catch {
        exitAnyway = false;
      }
      if (!exitAnyway) return;
    }
    try {
      await bridge?.request('shutdown', {}, 1200);
    } catch {
      // 助手可能已经退出。
    }
    stopNative('退出时关闭原生助手');
    allowQuit = true;
    app.quit();
  } finally {
    // An unexpected rejection or “返回应用” must not leave the close button permanently locked.
    if (!allowQuit) quitInProgress = false;
  }
}

const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!win) return;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  });

  app.setAppUserModelId('yet.another.xleaptic.windows');

  app.on('window-all-closed', () => {
    app.quit();
  });

  app.on('before-quit', event => {
    // 只有真正允许退出时才放行。quitInProgress 期间也必须 preventDefault，
    // 否则第二次关闭会绕过模式恢复直接退出。
    if (allowQuit) return;
    event.preventDefault();
    if (quitInProgress) return;
    void shutdownAndQuit();
  });

  void app.whenReady().then(() => {
    electronSession.defaultSession.setPermissionRequestHandler((_contents, _permission, callback) => {
      callback(false);
    });
    loadConfig();
    registerIpc();
    createWindow();
    startNative();
    log(
      `YAXleaptic Windows 原型启动；配置文件：${path.join(app.getPath('userData'), CONFIG_FILE_NAME)}`,
    );
  });
}
