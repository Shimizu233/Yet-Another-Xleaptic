/*
 * 渲染进程：只做显示与意图转发，所有状态来自主进程推送的快照。
 * 没有 Node 能力；CSP 禁止内联脚本与外连，所有文案都用 textContent 写入。
 */
import {GestureLabels, Gestures} from '../src/core/protocol';
import type {Gesture} from '../src/core/protocol';
import type {ActionResult} from './lib/channels';
import {canConnect, canScan, canStopScan} from './lib/guards';
import {parseShortcut} from './lib/keybind';
import type {UiSnapshot} from './lib/uiState';

interface YaxApi {
  getState(): Promise<UiSnapshot>;
  scan(): Promise<ActionResult>;
  stopScan(): Promise<ActionResult>;
  connect(address: string): Promise<ActionResult>;
  disconnect(): Promise<ActionResult>;
  setPreview(enabled: boolean): Promise<ActionResult>;
  setCustom(enabled: boolean): Promise<ActionResult>;
  setBinding(gesture: string, text: string): Promise<ActionResult>;
  resetBindings(): Promise<ActionResult>;
  manualTest(gesture: string): Promise<ActionResult>;
  setEditing(value: boolean): Promise<ActionResult>;
  restartNative(): Promise<ActionResult>;
  clearLog(): Promise<ActionResult>;
  subscribe(handler: (snapshot: UiSnapshot) => void): () => void;
}

interface Banner {
  id: number;
  level: 'info' | 'warn' | 'error';
  message: string;
}

interface BindingCell {
  input: HTMLInputElement;
  status: HTMLSpanElement;
  test: HTMLButtonElement;
}

const STATE_LABELS: Record<string, string> = {
  IDLE: '空闲',
  SCANNING: '扫描中',
  CONNECTING: '连接中',
  READY: '已连接',
};

let latest: UiSnapshot | null = null;
let bannerSequence = 0;
let banners: Banner[] = [];
const bindingCells = new Map<Gesture, BindingCell>();

function el<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`界面缺少元素 #${id}`);
  return node as T;
}

function api(): YaxApi {
  const bridge = (window as unknown as {yax?: YaxApi}).yax;
  if (!bridge) throw new Error('preload 未注入，无法与主进程通信');
  return bridge;
}

function removeAll(node: HTMLElement): void {
  while (node.firstChild) node.removeChild(node.firstChild);
}

function pushBanner(message: string, level: Banner['level']): void {
  bannerSequence += 1;
  const banner: Banner = {id: bannerSequence, level, message};
  banners = [...banners.slice(-2), banner];
  renderBanners();
  setTimeout(() => {
    banners = banners.filter(item => item.id !== banner.id);
    renderBanners();
  }, 10000);
}

async function run(action: () => Promise<ActionResult>): Promise<void> {
  try {
    const result = await action();
    if (!result.ok) pushBanner(result.error ?? '操作失败', 'error');
  } catch (error) {
    pushBanner(error instanceof Error ? error.message : String(error), 'error');
  }
}

function renderStatus(snapshot: UiSnapshot): void {
  const status = el<HTMLDivElement>('status');
  removeAll(status);
  const dot = document.createElement('span');
  if (snapshot.busy) dot.className = 'dot busy';
  else if (snapshot.connection.state === 'READY') dot.className = 'dot ready';
  else if (!snapshot.native.running) dot.className = 'dot off';
  else dot.className = 'dot';
  status.appendChild(dot);
  const state = STATE_LABELS[snapshot.connection.state] ?? snapshot.connection.state;
  const address = snapshot.address ? ` · ${snapshot.address}` : '';
  const busy = snapshot.busy ? ' · 忙碌' : '';
  status.appendChild(document.createTextNode(`${state}${address}${busy}`));
}

function renderBanners(): void {
  const container = el<HTMLDivElement>('banners');
  removeAll(container);
  const items: Banner[] = [];
  if (latest?.configError) {
    items.push({id: -1, level: 'error', message: latest.configError});
  }
  if (latest?.modeMismatch && latest.connection.state === 'READY') {
    items.push({
      id: -2,
      level: 'error',
      message:
        '戒指模式未核实或与配置不一致：已禁止按键注入。请重连并重新核对，或用原客户端恢复模式。',
    });
  }
  items.push(...banners);
  for (const item of items) {
    const node = document.createElement('div');
    node.className = `banner ${item.level}`;
    node.textContent = item.message;
    container.appendChild(node);
  }
}

function renderNativeHint(snapshot: UiSnapshot): void {
  const hint = el<HTMLParagraphElement>('native-hint');
  if (!snapshot.native.exists) {
    hint.textContent = `未找到原生助手：${snapshot.native.exePath}。请先运行 pnpm windows:build，或设置 YAX_NATIVE_EXE 指向已有 exe。`;
    return;
  }
  if (snapshot.native.fatal) {
    hint.textContent = `原生助手异常：${snapshot.native.fatal}。可点"重启原生助手"重试。`;
    return;
  }
  hint.textContent = snapshot.native.running
    ? `原生助手运行中：${snapshot.native.exePath}`
    : `原生助手未运行：${snapshot.native.exePath}`;
}

function renderDevices(snapshot: UiSnapshot): void {
  const list = el<HTMLUListElement>('devices');
  removeAll(list);
  if (snapshot.connection.state === 'READY') {
    const item = document.createElement('li');
    const label = document.createElement('span');
    label.textContent = `已连接${snapshot.address ? `：${snapshot.address}` : ''}`;
    item.appendChild(label);
    list.appendChild(item);
    return;
  }
  if (snapshot.devices.length === 0) {
    const item = document.createElement('li');
    item.className = 'meta';
    item.textContent =
      snapshot.connection.state === 'SCANNING' ? '扫描中，等待有名称的设备…' : '还没有设备，点上面的"扫描附近设备"。';
    list.appendChild(item);
    return;
  }
  for (const device of snapshot.devices) {
    const item = document.createElement('li');
    const left = document.createElement('div');
    const name = document.createElement('div');
    name.textContent = device.name;
    if (!device.hasCommandService) {
      const badge = document.createElement('span');
      badge.className = 'badge';
      badge.textContent = '可能不是戒指';
      name.appendChild(badge);
    }
    const meta = document.createElement('div');
    meta.className = 'meta';
    meta.textContent = `${device.address} · ${device.rssi} dBm${
      device.addressType ? ` · ${device.addressType}` : ''
    }`;
    left.append(name, meta);
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = '连接';
    button.disabled = snapshot.busy || !canConnect(snapshot.connection.state);
    button.addEventListener('click', () => {
      void run(() => api().connect(device.address));
    });
    item.append(left, button);
    list.appendChild(item);
  }
}

function renderMode(snapshot: UiSnapshot): void {
  const custom = el<HTMLInputElement>('custom');
  const preview = el<HTMLInputElement>('preview');
  custom.checked = snapshot.prefs.customEnabled;
  preview.checked = snapshot.prefs.preview;
  custom.disabled = snapshot.busy || snapshot.connection.state !== 'READY';
  preview.disabled = snapshot.busy || snapshot.address === '';

  const line = el<HTMLParagraphElement>('mode-line');
  const parts = [
    `当前模式：${snapshot.mode === null ? '未知' : snapshot.mode}${
      snapshot.mode === 9 ? '（事件模式）' : ''
    }`,
    `记录的原模式：${snapshot.prefs.previousMode === null ? '未知' : snapshot.prefs.previousMode}`,
    snapshot.prefs.customEnabled ? '自定义手势已启用' : '自定义手势未启用',
  ];
  let text = parts.join(' · ');
  if (snapshot.prefs.customEnabled && !snapshot.prefs.preview) {
    text += ' · 预览已关闭：真实手势会发送按键';
  }
  line.textContent = text;
  line.style.color = snapshot.prefs.customEnabled && !snapshot.prefs.preview ? 'var(--warn)' : '';
}

function buildBindingRows(): void {
  const body = el<HTMLTableSectionElement>('binding-rows');
  removeAll(body);
  for (const gesture of Gestures) {
    const row = document.createElement('tr');

    const nameCell = document.createElement('td');
    nameCell.textContent = GestureLabels[gesture];

    const inputCell = document.createElement('td');
    const input = document.createElement('input');
    input.type = 'text';
    input.spellcheck = false;
    input.placeholder = '例如 PageUp 或 Ctrl+Alt+PageUp';
    input.dataset.gesture = gesture;
    input.addEventListener('input', () => validateCell(gesture));
    input.addEventListener('change', () => {
      void run(async () => {
        const result = await api().setBinding(gesture, input.value);
        if (!result.ok) validateCell(gesture);
        return result;
      });
    });
    inputCell.appendChild(input);

    const statusCell = document.createElement('td');
    const status = document.createElement('span');
    status.className = 'status-text';
    statusCell.appendChild(status);

    const testCell = document.createElement('td');
    const test = document.createElement('button');
    test.type = 'button';
    test.className = 'ghost';
    test.textContent = '测试（3 秒）';
    test.addEventListener('click', () => {
      void run(() => api().manualTest(gesture));
    });
    testCell.appendChild(test);

    row.append(nameCell, inputCell, statusCell, testCell);
    body.appendChild(row);
    bindingCells.set(gesture, {input, status, test});
  }
}

function validateCell(gesture: Gesture): void {
  const cell = bindingCells.get(gesture);
  if (!cell) return;
  const parsed = parseShortcut(cell.input.value);
  if (!parsed.ok) {
    cell.input.classList.add('invalid');
    cell.status.className = 'status-text bad';
    cell.status.textContent = parsed.error;
    return;
  }
  cell.input.classList.remove('invalid');
  if (!parsed.shortcut) {
    cell.status.className = 'status-text';
    cell.status.textContent = '未绑定';
    return;
  }
  cell.status.className = 'status-text good';
  cell.status.textContent = parsed.shortcut.label;
}

function renderBindings(snapshot: UiSnapshot): void {
  if (bindingCells.size === 0) buildBindingRows();
  const locked = snapshot.address === '';
  const hint = el<HTMLParagraphElement>('binding-hint');
  hint.textContent = locked
    ? '还没有选择戒指：绑定按戒指地址分别保存，先扫描并连接一枚戒指后才能编辑。'
    : `当前戒指：${snapshot.address}`;
  hint.style.color = locked ? 'var(--warn)' : '';
  for (const row of snapshot.bindings) {
    const cell = bindingCells.get(row.gesture);
    if (!cell) continue;
    if (document.activeElement !== cell.input) {
      if (cell.input.value !== row.text) cell.input.value = row.text;
      validateCell(row.gesture);
      if (row.error) {
        cell.input.classList.add('invalid');
        cell.status.className = 'status-text bad';
        cell.status.textContent = row.error;
      }
    }
    cell.input.disabled = locked || snapshot.busy;
    cell.test.disabled =
      locked || snapshot.busy || snapshot.connection.state !== 'READY' || row.normalized === '';
  }
}

function renderLog(snapshot: UiSnapshot): void {
  const container = el<HTMLDivElement>('log');
  const wasAtBottom = container.scrollTop + container.clientHeight >= container.scrollHeight - 24;
  removeAll(container);
  for (const entry of snapshot.log) {
    const line = document.createElement('div');
    line.className = `log-line ${entry.level}`;
    const time = document.createElement('span');
    time.className = 'time';
    time.textContent = entry.time;
    line.append(time, document.createTextNode(entry.message));
    container.appendChild(line);
  }
  if (wasAtBottom) container.scrollTop = container.scrollHeight;
}

function renderCountdown(snapshot: UiSnapshot): void {
  const overlay = el<HTMLDivElement>('countdown');
  if (snapshot.countdown === null) {
    overlay.hidden = true;
    return;
  }
  overlay.hidden = false;
  el<HTMLElement>('countdown-number').textContent = String(snapshot.countdown);
}

function renderButtons(snapshot: UiSnapshot): void {
  const state = snapshot.connection.state;
  el<HTMLButtonElement>('scan').disabled =
    snapshot.busy || !snapshot.native.running || !canScan(state);
  el<HTMLButtonElement>('stop-scan').disabled =
    snapshot.busy || !snapshot.native.running || !canStopScan(state);
  el<HTMLButtonElement>('disconnect').disabled = snapshot.busy || snapshot.connection.state === 'IDLE';
  el<HTMLButtonElement>('restart-native').disabled = snapshot.busy;
  el<HTMLButtonElement>('reset-bindings').disabled = snapshot.busy || snapshot.address === '';
  el<HTMLButtonElement>('clear-log').disabled = false;
}

function render(snapshot: UiSnapshot): void {
  latest = snapshot;
  renderStatus(snapshot);
  renderBanners();
  renderNativeHint(snapshot);
  renderDevices(snapshot);
  renderMode(snapshot);
  renderBindings(snapshot);
  renderLog(snapshot);
  renderCountdown(snapshot);
  renderButtons(snapshot);
}

function bindControls(): void {
  el<HTMLButtonElement>('scan').addEventListener('click', () => {
    void run(() => api().scan());
  });
  el<HTMLButtonElement>('stop-scan').addEventListener('click', () => {
    void run(() => api().stopScan());
  });
  el<HTMLButtonElement>('disconnect').addEventListener('click', () => {
    void run(() => api().disconnect());
  });
  el<HTMLButtonElement>('restart-native').addEventListener('click', () => {
    void run(() => api().restartNative());
  });
  el<HTMLButtonElement>('reset-bindings').addEventListener('click', () => {
    if (!window.confirm('恢复默认绑定（上滑 PageUp、下滑 PageDown，其余清空）？')) return;
    void run(() => api().resetBindings());
  });
  el<HTMLButtonElement>('clear-log').addEventListener('click', () => {
    void run(() => api().clearLog());
  });

  el<HTMLInputElement>('preview').addEventListener('change', event => {
    const target = event.target as HTMLInputElement;
    void run(() => api().setPreview(target.checked));
  });
  el<HTMLInputElement>('custom').addEventListener('change', event => {
    const target = event.target as HTMLInputElement;
    void run(() => api().setCustom(target.checked));
  });

  const editing = (value: boolean): void => {
    void api().setEditing(value);
  };
  document.addEventListener('focusin', event => {
    const target = event.target as HTMLElement | null;
    if (target instanceof HTMLInputElement && target.type === 'text') editing(true);
  });
  document.addEventListener('focusout', event => {
    const target = event.target as HTMLElement | null;
    if (target instanceof HTMLInputElement && target.type === 'text') editing(false);
  });
  window.addEventListener('blur', () => editing(false));
}

async function main(): Promise<void> {
  bindControls();
  try {
    render(await api().getState());
    api().subscribe(render);
  } catch (error) {
    pushBanner(
      `无法读取主进程状态：${error instanceof Error ? error.message : String(error)}`,
      'error',
    );
  }
}

void main();
