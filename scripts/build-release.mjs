/**
 * 生成 Windows 便携版 Demo（复用已下载的 Electron 运行时，不引入打包工具）。
 *
 * 产出：
 *   release/FolioMind-uac-win32-x64/FolioMind.exe   （双击请求 UAC）
 *   release/FolioMind-uac-win32-x64.zip             （分发用压缩包）
 *
 * 验证：以 FOLIOMIND_SMOKE=1 启动打包后的 exe，检查启动日志里的 smoke health。
 *
 * 用法：node scripts/build-release.mjs [--name=FolioMind-<标识>-win32-x64]
 */

import { spawnSync } from 'node:child_process'
import { cp, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const projectRoot = join(dirname(fileURLToPath(import.meta.url)), '..')
const electronDist = join(projectRoot, 'node_modules', 'electron', 'dist')
const releaseRoot = join(projectRoot, 'release')
const appName = process.argv.find((argument) => argument.startsWith('--name='))?.slice(7) ?? 'FolioMind-uac-win32-x64'
if (!/^FolioMind-[A-Za-z0-9.-]{1,64}-win32-x64$/.test(appName)) {
  throw new Error('发布目录名须为 FolioMind-<标识>-win32-x64')
}
const outDir = join(releaseRoot, appName)
const zipPath = join(releaseRoot, `${appName}.zip`)
const smokeLog = join(releaseRoot, 'smoke.log')

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { stdio: 'inherit', cwd: projectRoot, ...options })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(`${command} ${args.join(' ')} 失败（exit ${result.status}）`)
}

/** 使用已安装的依赖构建，避免打包时重新解析依赖。 */
function buildApp() {
  const result = spawnSync('npm run build', {
    stdio: 'inherit',
    cwd: projectRoot,
    shell: true,
  })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(`npm run build 失败（exit ${result.status}）`)
}

/** C# 启动器源码：双击 FolioMind.exe 时带参数拉起 FolioMind-core.exe。String.raw 保留 \" 转义。 */
const LAUNCHER_SOURCE = String.raw`using System;
using System.Diagnostics;
using System.IO;

internal static class Launcher
{
    [STAThread]
    private static void Main(string[] args)
    {
        string dir = AppDomain.CurrentDomain.BaseDirectory;
        string dataDir = Path.Combine(dir, "userdata");
        string coreExe = Path.Combine(dir, "FolioMind-core.exe");
        string logPath = Path.Combine(dir, "launcher-error.log");

        try
        {
            Directory.CreateDirectory(dataDir);
            if (!File.Exists(coreExe))
            {
                File.WriteAllText(logPath, "missing core exe: " + coreExe);
                return;
            }

            var startInfo = new ProcessStartInfo
            {
                FileName = coreExe,
                Arguments = "--no-sandbox --disable-gpu --enable-logging --user-data-dir=\"" + dataDir + "\"",
                UseShellExecute = false,
                WorkingDirectory = dir
            };
            Process.Start(startInfo);
        }
        catch (Exception ex)
        {
            try { File.WriteAllText(logPath, ex.ToString()); } catch { }
        }
    }
}
`;

// C-04、NFR-S-08：Windows 在启动器运行前请求提升，用户取消时不会启动主程序。
const LAUNCHER_MANIFEST = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<assembly xmlns="urn:schemas-microsoft-com:asm.v1" manifestVersion="1.0">
  <assemblyIdentity type="win32" name="FolioMind.Launcher" version="1.0.0.0" />
  <trustInfo xmlns="urn:schemas-microsoft-com:asm.v3">
    <security>
      <requestedPrivileges>
        <requestedExecutionLevel level="requireAdministrator" uiAccess="false" />
      </requestedPrivileges>
    </security>
  </trustInfo>
</assembly>
`

/** 找 .NET Framework 的 C# 编译器。 */
function findCsc() {
  const root = process.env.WINDIR ?? process.env.SystemRoot ?? 'C:\\Windows'
  const candidates = [
    join(root, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'),
    join(root, 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe'),
  ]
  return candidates.find((candidate) => existsSync(candidate)) ?? null
}

async function main() {
  if (!existsSync(electronDist)) {
    throw new Error(`找不到 Electron 运行时：${electronDist}\n先执行 pnpm fetch:electron`)
  }
  const csc = findCsc()
  if (!csc) throw new Error('缺少 .NET Framework C# 编译器，无法生成带 UAC 清单的启动器')
  if (existsSync(outDir) || existsSync(zipPath)) {
    throw new Error(`发布路径已存在，请先将旧发布产物移至其他位置：${outDir} 或 ${zipPath}`)
  }

  console.log('1/5 构建项目…')
  buildApp()

  console.log('2/5 复制 Electron 运行时…')
  await mkdir(releaseRoot, { recursive: true })
  await mkdir(outDir)
  await cp(electronDist, outDir, { recursive: true })

  const originalExe = join(outDir, 'electron.exe')
  const coreExe = join(outDir, 'FolioMind-core.exe')
  const appExe = join(outDir, 'FolioMind.exe')
  if (!existsSync(originalExe)) throw new Error('运行时缺少 electron.exe')
  await rename(originalExe, coreExe)

  console.log('3/5 装配应用（resources/app）…')
  const appDir = join(outDir, 'resources', 'app')
  await rm(appDir, { recursive: true, force: true })
  await mkdir(appDir, { recursive: true })
  // 仅发布运行所需模块，避免将本地测试数据与日志带入便携包。
  for (const module of ['main', 'domain', 'ipc', 'renderer', 'shared', 'worker']) {
    await cp(join(projectRoot, 'dist', module), join(appDir, 'dist', module), { recursive: true })
  }

  const rootPackage = JSON.parse(await readFile(join(projectRoot, 'package.json'), 'utf8'))
  const appPackage = {
    name: 'foliomind',
    productName: 'FolioMind',
    version: rootPackage.version,
    description: rootPackage.description,
    main: 'dist/main/index.js',
    type: 'module',
    private: true,
  }
  await writeFile(join(appDir, 'package.json'), `${JSON.stringify(appPackage, null, 2)}\n`, 'utf8')

  // Electron 默认应用占位，留着会让 asar 优先于 resources/app 的排查变复杂。
  const defaultAsar = join(outDir, 'resources', 'default_app.asar')
  if (existsSync(defaultAsar)) await rm(defaultAsar, { force: true })

  console.log('4/5 校验产物结构…')
  for (const rel of ['package.json', 'dist/main/index.js', 'dist/main/preload.cjs', 'dist/renderer/index.html']) {
    const target = join(appDir, rel)
    if (!existsSync(target)) throw new Error(`打包产物缺少 ${rel}`)
  }
  const manifest = JSON.parse(await readFile(join(appDir, 'package.json'), 'utf8'))
  if (manifest.main !== 'dist/main/index.js' || manifest.type !== 'module') {
    throw new Error(`打包 package.json 入口不正确：${JSON.stringify(manifest)}`)
  }
  console.log('   入口、preload、渲染层齐全')

  // WinExe 启动器经 UAC 批准后，以便携数据目录启动 Electron。
  console.log('4/5 生成双击启动器（FolioMind.exe）…')
  const launcherSource = join(outDir, 'Launcher.cs')
  const launcherManifest = join(outDir, 'Launcher.manifest')
  await writeFile(launcherSource, LAUNCHER_SOURCE, 'utf8')
  await writeFile(launcherManifest, LAUNCHER_MANIFEST, 'utf8')
  const appIcon = join(outDir, 'app.ico')
  // 启动器默认没有图标；从 Electron 运行时提取图标嵌入，避免显示空白/通用图标。
  const iconScript = `Add-Type -AssemblyName System.Drawing; $i=[System.Drawing.Icon]::ExtractAssociatedIcon('${coreExe}'); if ($i) { $s=[System.IO.File]::Create('${appIcon}'); $i.Save($s); $s.Close() }`
  const iconResult = spawnSync('powershell', ['-NoProfile', '-Command', iconScript], { encoding: 'utf8' })
  const iconArgs = iconResult.status === 0 && existsSync(appIcon) ? [`/win32icon:${appIcon}`] : []
  if (iconArgs.length === 0) console.warn('   未能提取图标，启动器将使用默认图标')

  run(csc, ['/nologo', '/target:winexe', ...iconArgs, `/win32manifest:${launcherManifest}`, `/out:${appExe}`, launcherSource])
  const launcherImage = await readFile(appExe)
  if (!launcherImage.includes(Buffer.from('<requestedExecutionLevel level="requireAdministrator" uiAccess="false" />'))) {
    throw new Error('启动器缺少 requireAdministrator 清单')
  }
  await rm(launcherSource)
  await rm(launcherManifest)

  const readme = join(outDir, '运行说明.txt')
  const readmeBody = [
    `FolioMind ${rootPackage.version} 运行说明`,
    '',
    '1. 双击「FolioMind.exe」，在 Windows UAC 中批准后启动，取消则结束本次启动。',
    '2. 保留整个解压目录，启动器需要同目录的 FolioMind-core.exe 和运行时文件。',
    '3. 数据与日志保存在程序目录下的 userdata 文件夹，启动日志为 userdata\\startup.log。',
    '4. 本地模型模式会检测同一服务上的已安装向量模型。使用 Ollama 时可运行 ollama pull qwen3-embedding:0.6b 启用该能力。',
    '',
  ].join('\r\n')
  await writeFile(readme, `\uFEFF${readmeBody}`, 'utf8')

  if (process.argv.includes('--skip-smoke')) {
    console.log('4/5 跳过冒烟：当前会话无法启动 Electron GUI，需在桌面会话双击验证')
  } else {
    console.log('4/5 冒烟启动（FOLIOMIND_SMOKE=1）…')
    await rm(smokeLog, { force: true })
    const smokeDataDir = await mkdtemp(join(releaseRoot, 'smoke-uac-'))
    const smoke = spawnSync(coreExe, [
      '--no-sandbox',
      '--disable-gpu',
      `--user-data-dir=${smokeDataDir}`,
    ], {
      cwd: outDir,
      encoding: 'utf8',
      timeout: 120_000,
      env: { ...process.env, FOLIOMIND_SMOKE: '1', FOLIOMIND_STARTUP_LOG: smokeLog },
    })
    const log = existsSync(smokeLog) ? await readFile(smokeLog, 'utf8') : ''
    const healthLine = log.split(/\r?\n/).find((line) => line.includes('smoke health')) ?? ''
    if (smoke.status !== 0 || healthLine === '') {
      console.error('冒烟启动失败：')
      console.error(`exit=${smoke.status} signal=${smoke.signal}`)
      console.error(smoke.stdout ?? '')
      console.error(smoke.stderr ?? '')
      console.error(log.split(/\r?\n/).slice(-12).join('\n'))
      throw new Error('打包产物启动失败，未生成发行版')
    }
    console.log(`   ${healthLine.trim()}`)
  }

  console.log('5/5 压缩分发包…')
  run('tar.exe', ['-a', '-cf', zipPath, '-C', releaseRoot, appName])

  const exeStat = await stat(appExe)
  const coreStat = await stat(coreExe)
  const zipStat = await stat(zipPath)
  const entries = await readdir(outDir)
  console.log('')
  console.log('完成：')
  console.log(`  程序目录：${outDir}`)
  console.log(`  启动器：${appExe}（${(exeStat.size / 1024).toFixed(1)} KB，双击它）`)
  console.log(`  主程序：${coreExe}（${(coreStat.size / 1024 / 1024).toFixed(1)} MB）`)
  console.log(`  分发包：${zipPath}（${(zipStat.size / 1024 / 1024).toFixed(1)} MB）`)
  console.log(`  目录内条目：${entries.length}`)
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
})
