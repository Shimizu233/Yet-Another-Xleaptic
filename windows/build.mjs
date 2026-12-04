#!/usr/bin/env node
/*
 * Windows 原型构建：先用 esbuild 打包三个入口，再按需构建 C# 原生助手。
 *
 * - main.mts     → windows/dist/main.js    (CJS, electron 保持 external)
 * - preload.mts  → windows/dist/preload.js (CJS, electron 保持 external)
 * - renderer.mts → windows/dist/renderer.js (IIFE, 浏览器环境, 被 index.html 加载)
 *
 * 原生助手由 windows/native 的 .NET 工程提供。工程缺失时只跳过 dotnet 一步并给出提示，
 * 这样 Electron 界面可以先单独验收；工程存在但编译失败则以非零退出码结束。
 */
import {spawn} from 'node:child_process';
import {copyFileSync, existsSync, mkdirSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {build} from 'esbuild';

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.join(here, 'dist');
const generatedBanner = {
  js: '/* eslint-disable */\n/* 由 windows/build.mjs 生成，请勿手工编辑。 */',
};

const shared = {
  bundle: true,
  sourcemap: true,
  logLevel: 'warning',
  banner: generatedBanner,
};

async function bundleAll() {
  mkdirSync(dist, {recursive: true});
  await build({
    ...shared,
    entryPoints: [path.join(here, 'main.mts')],
    outfile: path.join(dist, 'main.js'),
    platform: 'node',
    target: 'node20',
    format: 'cjs',
    external: ['electron'],
  });
  await build({
    ...shared,
    entryPoints: [path.join(here, 'preload.mts')],
    outfile: path.join(dist, 'preload.js'),
    platform: 'node',
    target: 'node20',
    format: 'cjs',
    external: ['electron'],
  });
  await build({
    ...shared,
    entryPoints: [path.join(here, 'renderer.mts')],
    outfile: path.join(dist, 'renderer.js'),
    platform: 'browser',
    target: 'chrome120',
    format: 'iife',
  });
  // 页面与样式保持纯静态：index.html 位于 windows/，这里复制进 dist 让 dist 自包含。
  for (const file of ['index.html', 'style.css']) {
    copyFileSync(path.join(here, file), path.join(dist, file));
  }
}

function runDotnet(args, cwd) {
  return new Promise(resolve => {
    const child = spawn('dotnet', args, {cwd, stdio: 'inherit', windowsHide: true});
    child.on('error', error => {
      console.error(`[windows] 无法启动 dotnet：${error.message}`);
      resolve(1);
    });
    child.on('exit', code => resolve(code ?? 1));
  });
}

const nativeProject = path.join(here, 'native', 'YAXleaptic.Native.csproj');

await bundleAll();
console.log('[windows] esbuild 完成：windows/dist/{main,preload,renderer}.js + index.html + style.css');

if (!existsSync(nativeProject)) {
  console.warn('[windows] 未找到 windows/native/YAXleaptic.Native.csproj，跳过 .NET 构建。');
  console.warn('[windows] 界面仍可启动，但没有原生助手时无法扫描、连接或发送按键。');
  process.exit(0);
}

const code = await runDotnet(['build', nativeProject, '-c', 'Release', '--nologo'], here);
if (code !== 0) {
  console.error(`[windows] dotnet build 失败（退出码 ${code}）。`);
  process.exit(code);
}
console.log('[windows] .NET 原生助手构建完成。');
