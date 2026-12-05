# YAXleaptic

Leaptic 戒指的独立 Android / Windows 手势控制原型。Android 包名 **`yet.another.xleaptic`**，可与原 `io.github.xleaptic` 同时安装；不读取或覆盖原应用数据。

## 当前原型功能

- 扫描系统已连接、已配对及附近 BLE 设备，仅显示有非空名称的设备，连接 Leaptic 双 GATT 通道。
- TypeScript 实现 16 字节命令帧、校验、自定义触控模式读写与回读。
- 识别上滑、下滑、单击、双击、三击、长按；相邻点击按 450ms 归组。
- 为每枚戒指分别保存六个手势的动作绑定。
- 支持播放/暂停、上下曲、媒体音量、提示音、戒指震动、打开应用、定向广播、相机快门、屏幕点按及四向滑屏。
- Kotlin `AccessibilityService` 在注入当刻检查锁屏、输入法、焦点窗口、系统界面、目标包名和触控区域。
- 可开启仅预览模式；编辑绑定期间也会拦截真实手势，避免配置时误执行。显式“测试动作”不受预览拦截。
- App 内日志显示连接、识别和执行结果。

不包含健康记录、后台健康同步、闹钟或 Swift 上游的消息推送/实时心率等额外功能。

Windows 初步实现位于 [windows/](windows/README.md)：Electron + 共享 TypeScript 协议核心 + .NET WinRT/Win32 助手，支持具名设备扫描、BLE 直连、六手势快捷键、默认预览和原模式恢复。首版不包含 HID 提权、局域网中继、安装器或代码签名，且尚未经过真实戒指验证。

## 构建

要求：受支持的 Node.js（本机使用 24.19.0）、pnpm、Android SDK。原生代码只有 Kotlin，没有手写 Java 源文件。

```powershell
pnpm install
pnpm typecheck
pnpm test -- --runInBand
pnpm lint

cd android
.\gradlew.bat :app:assembleDebug
# 脱离 Metro、直接安装的原型包
.\gradlew.bat :app:assembleRelease
```

APK 输出：

```text
android/app/build/outputs/apk/debug/app-debug.apk
android/app/build/outputs/apk/release/app-release.apk
```

日常开发用 debug；脱离电脑直接安装测试用 **release**。当前 release 仅复用模板调试签名并关闭混淆，不是正式发布包。

### Windows 原型

需要 Windows 10 2004 或更新版本、.NET 8 SDK：

```powershell
pnpm windows:typecheck
pnpm windows:build
pnpm windows:start
# 可选：生成单文件便携测试 EXE
pnpm windows:package
```

详细使用顺序、快捷键语法和安全边界见 [Windows 原型说明](windows/README.md)。`windows:start` 会打开桌面窗口；`windows:package` 只生成 `windows/release/YAXleaptic-Windows-x64.exe` 供本地测试，不创建 GitHub Release 或安装包。

SDK 路径通过 `ANDROID_HOME` / `ANDROID_SDK_ROOT` 或本机 `android/local.properties` 提供；后者已被 Git 忽略。提交不包含内部目录 `.inner/`。

## 手机测试顺序

逐项测试请使用 [TESTING.md](TESTING.md)；下面是快速上手顺序。

1. 安装 debug APK，打开系统蓝牙。Android 12+ 允许“附近设备”；Android 8–11 还需定位权限并打开系统定位。
2. 点 **扫描戒指**，选择自己的 Leaptic 设备并等待“戒指已连接”。无名或空白名称的设备不会进入列表；若戒指首条广播无名，等后续带名称的广播即可。
3. 点 **开启无障碍服务**，在系统列表中选择 **YAX 手势控制**并开启。返回 App 后应显示已开启。
4. 先打开任一手势的编辑器，用“提示音”或“音量”测试系统动作。测试点按时，可先选 50%/50%，在本 App 内观察日志中的系统完成回调。
5. 返回主页面，开启 **自定义手势与动作**。App 会读取原模式、切换为事件模式并回读确认；关闭时恢复先前模式。
6. 保存六个手势的绑定。需要只检查识别时点 **预览手势（不执行动作）**；关闭预览后才会执行绑定。单击会等待 450ms；三击会立即触发。戒指连续约 5 分钟没有触控时可能休眠，先双击触控区唤醒，再做目标手势。
7. 在目标应用内测试点按/滑屏。锁屏、输入法弹出、系统设置、权限弹窗、画中画或目标相机不匹配时，触控会被有意阻止。

### 定向广播契约

- Action：`yet.another.xleaptic.action.RING_GESTURE`
- 字符串 Extra：`gesture`
- 取值：`SWIPE_UP`、`SWIPE_DOWN`、`SINGLE_TAP`、`DOUBLE_TAP`、`TRIPLE_TAP`、`LONG_PRESS`
- 必须填写接收方包名，发送显式广播。

## 原型边界

- 首版预期场景是按 Home 切换到目标应用，不保证划掉任务或进程回收后继续控制；此时请重新打开 App 并连接。当前版本没有前台常驻服务、自动重连、Headless JS 或后台调度。
- 单击/双击的延迟刷新目前使用 RN JS 定时器；跨应用长驻和进程回收场景需要真机验证后再加固。
- 仅应在一个戒指客户端中启用自定义手势。原 xleaptic 与 YAXleaptic 同时连接并执行动作可能互相抢占或重复执行。
- 相机快门本质上是校验目标包名后的坐标点按；更换相机布局或屏幕方向后需重新校准。
- debug 包使用模板调试签名，仅用于测试，不作为正式发布签名。

## 后续 ADB 排障

连接手机并授权后可抓取：

```powershell
adb logcat -s YAXleaptic:I YAXleapticAction:I ReactNativeJS:I
```

同时记录 App 内“运行日志”、手机 Android 版本、戒指固件、具体操作和预期/实际动作，能最快定位问题。

## 许可证与上游

本项目的原创代码使用 [MIT License](LICENSE)。

本项目包含对 [uiharuayako/xleaptic](https://github.com/uiharuayako/xleaptic) 的跨语言直接改编，参考提交包括 `adbe51e07b7eb8bcb0f965b8d661d30642770f88` 与 `f0fc5cabe5e42cb1e1aeab66dd5ccb7e826cc7ea`（v0.3.1）。这些衍生文件及其对应测试继续适用 [Apache License 2.0](LICENSE-APACHE)，并带有指向 [NOTICE](NOTICE) 的修改说明；**MIT 不覆盖或替代这部分上游义务**。

React Native CLI 模板及默认资源适用 [React Native MIT License](LICENSE-REACT-NATIVE)。各构建依赖仍分别遵循其自身许可证。

直接分发的 APK 也在 `assets/licenses/` 内包含上述许可与 NOTICE 文本。
