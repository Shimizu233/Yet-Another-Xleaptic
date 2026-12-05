# YAXleaptic Windows 原型（Electron + C# 助手）

这是 YAXleaptic 的 Windows 桌面原型：连接 Leaptic 戒指，把手势识别成键盘快捷键。
它与 Android 版共用 `src/core/protocol.ts` 的命令帧、`base64.ts` 的编解码和
`devices.ts` 的"只显示有名称设备"规则，但**没有**共享 Android 的无障碍注入逻辑。

> 首版仅供原型验证：**还没有在真实戒指上验证过**，也**不包含** HID 提权（走 HID/驱动注入、
> 可以越过 UIPI 的那条路）和局域网控制。

## 组成

```text
windows/
  main.mts          Electron 主进程：窗口、IPC、配置持久化、模式切换、注入闸门
  preload.mts       contextBridge 暴露的窄 API（渲染进程拿不到任意通道）
  renderer.mts      纯 DOM 界面，只渲染主进程推来的快照
  index.html        严格 CSP 的页面骨架
  style.css         样式（无内联脚本/样式）
  build.mjs         esbuild 打包 + dotnet Release 构建
  tsconfig.json     Windows 侧独立的类型检查配置（Node + DOM）
  lib/              可单元测试的纯逻辑
    keybind.ts      快捷键文本 → 虚拟键码
    config.ts       逐戒指配置与失败关闭的解析
    mode.ts         EVENT_MODE=9 的进入/恢复决策
    recovery.ts     断开/退出前的恢复流程
    ringSession.ts  一次连接内的写完成 / 通知 / 手势解码状态机
    bridge.ts       原生助手 JSON-lines 协议客户端（超时、坏行、退出）
    actions.ts      真实手势是否允许注入
    channels.ts     IPC 通道名
    uiState.ts      渲染快照类型
  native/            C# 原生助手（BLE + SendInput），由独立任务实现
```

构建产物在 `windows/dist/{main,preload,renderer}.js`（已加入 `.gitignore`）。

## 构建与启动

要求：

- Node.js ≥ 22.11（本机 24.19）、pnpm
- Windows 10 2004（10.0.19041）或更新版本
- 构建原生助手需要 .NET 8 SDK；只验收界面时可以不构建原生助手

```powershell
pnpm install

# 类型检查（两套配置：React Native 侧 + Windows 侧）
pnpm typecheck
pnpm windows:typecheck

# 打包 Electron 三个入口，并在 windows/native 存在时执行 dotnet build -c Release
pnpm windows:build

# 打包后启动（会打开桌面窗口）
pnpm windows:start

# 生成自包含的 Windows x64 单文件便携程序
pnpm windows:package

# 单测
pnpm test -- --runInBand
```

`pnpm windows:build` 在 `windows/native/YAXleaptic.Native.csproj` 缺失时只做 esbuild 并打印提示，
这样界面可以先单独验收；工程存在但编译失败时会以非零退出码结束。

`pnpm windows:package` 会额外执行 `dotnet publish --self-contained` 和原生助手自测，然后用
electron-builder 生成 `windows/release/YAXleaptic-Windows-x64.exe`。这是不需要安装 Node/.NET 的
Portable 测试程序；Electron 与原生助手会随包释放到临时目录，退出时关闭。它没有代码签名，
首次运行可能出现 SmartScreen。配置仍写入 `%APPDATA%\yet-another-xleaptic`，不随 EXE 携带。

原生助手预期路径：

```text
windows/native/bin/Release/net8.0-windows10.0.19041.0/YAXleaptic.Native.exe
```

可用环境变量覆盖：

| 变量 | 作用 |
| --- | --- |
| `YAX_NATIVE_EXE` | 指定已有原生助手 exe 的绝对路径 |
| `YAX_DEBUG=1` | 把界面日志同时打印到 Electron 的 stdout，便于无窗口排障 |
| `YAX_DEVTOOLS=1` | 启动时打开 DevTools |

## 使用顺序（建议照做）

1. 打开 Windows 蓝牙；**先关掉原 xleaptic / 手机端**，避免两个客户端争用戒指。
2. 点 **扫描附近设备**（15 秒）。列表只显示**有名称**的设备，`可能不是戒指` 徽标表示广播里没有命令服务。
3. 点 **连接**。状态变成"已连接"后，程序会自动读一次当前手势模式并写进日志。
4. 保持 **预览** 勾选（默认开启）。此时戒指手势只会出现在日志里，不会发送任何按键。
5. 在"六手势快捷键"里填写绑定。默认：上滑 `PageUp`、下滑 `PageDown`；留空表示不绑定。
6. 用每行的 **测试（3 秒）** 验证：点下后 3 秒内把目标窗口切到前台，倒计时结束才发送按键。
   手动测试不受预览开关影响（它本来就是显式测试）。
7. 确认无误后，取消 **预览**，再勾选 **启用自定义手势**。程序会读当前模式、按需先写 0 再写 9、
   回读确认，并把读到的原始模式按戒指地址存进配置。
8. 结束使用时点 **断开连接** 或直接退出程序：都会先尽力把戒指恢复成原始模式。

## 安全默认值 / 必须遵守的闸门

- **默认预览开启**：只识别、只写日志，不注入。
- **编辑中不注入**：快捷键输入框获得焦点时，即便预览已关闭也不会执行真实手势。
- **忙碌不注入**：扫描、连接、模式切换、手动测试倒计时期间一律不注入。
- **配置失败关闭**：配置文件版本未知或字段非法时，不沿用该文件，回退默认值（预览开、未启用），
  把坏文件备份为 `windows-config.json.invalid-<时间戳>.json`，并在界面顶部常驻错误提示。
- **未知原模式不猜测恢复**：只有**本次启用时真的读到并保存过** `original` 才允许写回。
  `previousMode` 缺失而当前又是事件模式时，程序不写入、不报告成功、不清理"已启用"状态，
  而是明确提示用原客户端（xleaptic）把模式改回去。
- **模式未核实也关闭注入**：每次连接先清除旧模式读数；回读失败、掉线或实际模式失配时，真实手势均不注入。
- **恢复失败必须显式提示**：断开/退出前恢复失败会弹出错误对话框并留在日志里，绝不静默。退出时可选择“返回应用”重试，或明确选择“仍要退出”；待恢复记录会保留。
- 关闭预览后按键是**全局注入**，会进入当前前台窗口；注入目标由 Windows 当前焦点决定。

## 配置

位置：Electron userData 目录下的 `windows-config.json`
（本机通常是 `%APPDATA%\yet-another-xleaptic\windows-config.json`）。

结构（版本固定为 `1`，其他版本一律拒绝载入）：

```json
{
  "version": 1,
  "lastAddress": "AA:BB:CC:DD:EE:FF",
  "rings": {
    "AA:BB:CC:DD:EE:FF": {
      "previousMode": 3,
      "customEnabled": false,
      "preview": true,
      "bindings": { "SWIPE_UP": "PageUp", "SWIPE_DOWN": "PageDown" }
    }
  }
}
```

每枚戒指独立保存 `previousMode` / `customEnabled` / `preview` / `bindings`。

## 快捷键语法

格式：`修饰键 + 主键`，修饰键只能是 `Ctrl` / `Alt` / `Shift`，顺序无关，落盘统一成
`Ctrl+Alt+Shift+主键`。空串表示不绑定。

| 类别 | 可用主键 | 虚拟键码 |
| --- | --- | --- |
| 翻页 | `PageUp`(`PgUp`) / `PageDown`(`PgDn`) | 0x21 / 0x22 |
| 方向 | `Up` / `Down` / `Left` / `Right` | 0x26 / 0x28 / 0x25 / 0x27 |
| 编辑 | `Home` `End` `Insert` `Delete` `Backspace` | 0x24 0x23 0x2D 0x2E 0x08 |
| 控制 | `Space` `Enter` `Esc` `Tab` | 0x20 0x0D 0x1B 0x09 |
| 字符 | `A`–`Z` / `0`–`9` | 0x41–0x5A / 0x30–0x39 |
| 功能键 | `F1`–`F24` | 0x70–0x87 |

`Win` / `Cmd` / `Meta` / `Super`、重复修饰键（`Ctrl+Control+A`）、缺少主键（`Ctrl+Shift`）、
未知按键（`Ctrl+Foo`）都会被拒绝，界面里直接显示原因，不会写入配置。

## 原生助手契约（摘要）

`stdin`/`stdout` 都是 UTF-8 JSON-lines；主进程每发一条命令，助手**恰好**回一条
`{"type":"ok","id":…}` 或 `{"type":"error","id":…,"error":{"code":…,"message":…}}`。

- 命令：`scan{durationMs}` `stopScan` `connect{address,addressType?}` `disconnect`
  `write{data:base64}`（ok 表示 GATT 写完成）`send{key,modifiers,ownerPid}` `ping` `shutdown`
- 事件：`state` / `device` / `notification{data,monotonicMs}` / `log`
- 时间统一使用原生侧单调时钟 `monotonicMs`；单击/双击的 450ms 归组由 `GestureDecoder`
  配合一个 450ms 计时器完成。

主进程对每一帧写入和回读都有超时；助手退出、管道写失败或输出坏行时，
所有等待中的请求会立即被拒绝，界面显示原因而不是一直转圈。

## 风险与已知边界

- **未经真戒指验证**：协议字段来自上游 xleaptic 的逆向实现，Windows BLE 栈也可能有差异。
- **不含 HID 提权，也绕不过 UIPI**：HID 提权是以 HID/驱动方式注入，UIPI 是 Windows 的
  完整性级别隔离，两者不是一回事。本版只走 `SendInput`，所以目标窗口完整性级别更高
  （管理员终端、UAC 界面、部分带反作弊的游戏）时会被 UIPI 拦下：原生助手返回
  `SENDINPUT_PARTIAL`（只接受部分按键）或 `NO_FOREGROUND_WINDOW` 等错误码，
  界面把 `code` 和原因一起写进运行日志，手动测试还会弹出错误提示条。
- **不会静默"成功"**：前台窗口是本程序自己的界面时返回 `OWNER_FOREGROUND`、
  前台就是助手进程时 `SELF_FOREGROUND`、物理按键仍按住时 `KEYS_HELD`——
  这些都会作为错误显示，而不是假装发成功。
- **不含局域网/远程控制**：只有本机 BLE + 本机按键。
- **无双客户端互斥**：原 xleaptic 与本程序同时连接同一枚戒指仍可能互相抢占，请只用一个。
- **不保证跨会话恢复**：连接中断（`state` 非 READY）时会取消等待中的回读并清掉点击归组计时器，
  但戒指侧的 `EVENT_MODE` 状态只有下次连接后再关闭自定义手势才能恢复。没有记录过原模式时会
  失败关闭并提示用原客户端处理。
- **锁屏/切换用户**：按键注入会被系统拦截；本程序不做锁屏检测。
- **单实例**：第二个实例直接退出并唤醒已有窗口，避免两个进程争用同一个助手。
- 退出时如果恢复失败会弹窗等待确认；可返回应用重连并恢复，也可明确选择仍要退出。不要强杀进程来绕过提示。

## 排障

```powershell
# 让界面日志同时进 stdout，并打开 DevTools
$env:YAX_DEBUG = "1"; $env:YAX_DEVTOOLS = "1"
pnpm windows:start

# 直接跑助手，验证协议（粘贴一行命令回车）
windows\native\bin\Release\net8.0-windows10.0.19041.0\YAXleaptic.Native.exe
{"type":"cmd","id":1,"command":"ping"}
```

界面日志、配置路径、原生助手路径都会在启动时写进"运行日志"，反馈问题时请一起附上。
