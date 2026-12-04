# YAXleaptic.Native（Windows 原生助手）

给 Electron 外壳用的 JSON-lines 控制台 EXE：WinRT BLE 扫描/连接/命令写入/通知转发，以及
Win32 `SendInput` 键盘注入。没有第三方 NuGet，只用 BCL + Windows SDK 投影 + user32。

适配自 xleaptic `desktop/src/ble.rs` 与 `desktop/src/keyboard/windows.rs`，衍生文件带
Apache-2.0 头并指向仓库根 `LICENSE-APACHE` / `NOTICE`；其余为本仓库原创，MIT。

## 构建与自检

```powershell
dotnet build -c Release windows/native/YAXleaptic.Native.csproj
windows/native/bin/Release/net8.0-windows10.0.19041.0/YAXleaptic.Native.exe --self-test
```

`--self-test` 不碰蓝牙、不注入按键，只校验 `INPUT` 布局（x64=40 / x86=28）、地址解析往返、
16 字节帧解码、纯组合键计划和扫描代次闸门；全部通过返回 0。

## 运行

空参数启动后从 stdin 逐行读命令，stdout 只输出 JSON（每行一个对象，自动 flush），
stderr 仅供人看。stdin 关闭时停止扫描、断开连接后退出。

```powershell
'{"type":"cmd","id":1,"command":"ping"}' | windows/native/bin/Release/net8.0-windows10.0.19041.0/YAXleaptic.Native.exe
```

命令严格串行处理：一条命令处理完才读下一条（`scan` 除外，它立即回 ok，扫描在后台跑）。

## 契约

输入：`{"type":"cmd","id":<number>,"command":<...>, ...}`，每个命令恰好回一条
`{"type":"ok","id":...}` 或 `{"type":"error","id":...,"error":{"code","message"}}`。

| 命令 | 参数 | 说明 |
|---|---|---|
| `scan` | `durationMs?`（默认 15000，夹在 1000..300000） | 立即 ok，随后异步发 `state` SCANNING / `device` / 到期或停止时 `state` IDLE |
| `stopScan` | — | 实际停止扫描时发 `state` IDLE 并回 ok；空操作不改写连接状态 |
| `connect` | `address`、`addressType?`（`Public`/`Random`） | 先停扫描、断开旧连接，订阅完成后发 READY 再回 ok；失败时发 `IDLE`（带 address）再回 error |
| `disconnect` | — | 尽力关通知、解事件、释放 service/session/device，回 ok |
| `write` | `data`（base64，恰好 16 字节） | 按 TX 属性选 with/without response；ok 表示 GATT 写完成 |
| `send` | `key`、`modifiers[]`、`ownerPid` | Ctrl/Alt/Shift 组合键注入；ok 的 `data.events` 是送出的按键事件数 |
| `ping` | — | `data.inputSize`（当前进程的 `INPUT` 大小） |
| `shutdown` | — | 先断开再 ok，然后退出 |

事件：

- `state`：`IDLE` / `SCANNING` / `CONNECTING` / `READY`，带 `detail`，连接相关事件带 `address`。
- `device`：`{address, name, rssi, source:"ADVERTISEMENT", addressType, hasCommandService}`。
  按地址聚合，匿名广播、地址 0、`rssi == -127`、名称 trim 后为空的一律丢弃；
  同名地址只有第一次拿到名字时才发一次。
- `notification`：`{data:<原始 base64>, monotonicMs}`；不做任何手势解析。
- `log`：`{message}`，只用于诊断性提示。

错误码：`BAD_JSON`、`BAD_REQUEST`、`UNKNOWN_COMMAND`、`BAD_ADDRESS`、`BAD_BASE64`、
`BAD_LENGTH`、`TIMEOUT`、`NOT_CONNECTED`、`DEVICE_NOT_FOUND`、`NOT_SUPPORTED`、
`GATT_ERROR`、`BLUETOOTH_ERROR`、`NO_FOREGROUND_WINDOW`、`UNVERIFIED_FOREGROUND`、
`OWNER_FOREGROUND`、`SELF_FOREGROUND`、`KEYS_HELD`、`SENDINPUT_PARTIAL`、`INTERNAL`。

## 状态事件的并发规则

所有 `state` 事件都经 `ScanStatePublisher` 的唯一互斥锁发出，扫描代次在其中原子地
“校验并发布”：

- `scan` 先 `Prepare` 预留代次 → 会话 `Register` → 回 `ok` → 最后才 `Start` 启动扫描线程，
  因此回调不可能看到未登记的代次（SCANNING 不会被吞，完成事件不会落到新代次上）。
- `connect`/`stopScan`/`shutdown` 先 `Invalidate` 再停 watcher；被取代的扫描结束时只产生
  `log`，不会写 `IDLE`。
- `CONNECTING`/`READY`/`IDLE` 与扫描回调共用同一把锁，顺序确定、不会交错。

## 安全边界

- 只注入 Ctrl/Alt/Shift 组合键；目标键不能是修饰键或 Windows 键，任一 Windows 键正被按住即拒绝。
- 前台窗口属于 `ownerPid`（Electron 自己）或本进程时拒绝注入；`GetWindowThreadProcessId`
  拿不到线程/进程（无法核验所有者）时同样拒绝（`UNVERIFIED_FOREGROUND`）。
- 目标键已按住、或存在未被请求的修饰键被按住时拒绝，避免把用户的按键状态搅乱。
- `SendInput` 只接受部分事件时，按“实际按下”的键逆序补发释放，再返回 `SENDINPUT_PARTIAL`。
- 不做 HID 提权、不做 LAN、不解析手势和快捷键字符串（后两者在 TS 侧）。

## 已知硬件边界

- 扫描/连接/通知需要真实蓝牙适配器与戒指；`--self-test` 与 `ping` 不需要。
- 未验证：真实戒指的连接、CCCD 订阅、通知时序与 16 帧写入；未在 x86 进程下运行（布局已断言）。
- 跨 UIPI 提权窗口注入会失败，这是 `SENDINPUT_PARTIAL` 的常见原因。
