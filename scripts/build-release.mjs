/**
 * 生成 Windows 便携版 Demo（复用已下载的 Electron 运行时，不引入打包工具）。
 *
 * 产出：
 *   release/FolioMind-demo-win32-x64/FolioMind.exe   （可双击运行）
 *   release/FolioMind-demo-win32-x64.zip             （分发用压缩包）
 *
 * 验证：以 FOLIOMIND_SMOKE=1 启动打包后的 exe，检查启动日志里的 smoke health。
 *
 * 用法：node scripts/build-release.mjs
 */

import { spawnSync } from 'node:child_process'
import { cp, mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const projectRoot = join(dirname(fileURLToPath(import.meta.url)), '..')
const electronDist = join(projectRoot, 'node_modules', 'electron', 'dist')
const releaseRoot = join(projectRoot, 'release')
const appName = 'FolioMind-demo-win32-x64'
const outDir = join(releaseRoot, appName)
const zipPath = join(releaseRoot, `${appName}.zip`)
const smokeLog = join(releaseRoot, 'smoke.log')

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { stdio: 'inherit', cwd: projectRoot, ...options })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(`${command} ${args.join(' ')} 失败（exit ${result.status}）`)
}

/** Windows 上 pnpm 是 .cmd：Node 不允许直接 spawn，必须经 shell。 */
function runPnpm(args) {
  const result = spawnSync(`pnpm ${args.join(' ')}`, {
    stdio: 'inherit',
    cwd: projectRoot,
    shell: true,
  })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(`pnpm ${args.join(' ')} 失败（exit ${result.status}）`)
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

/** 找 .NET Framework 的 C# 编译器；找不到时调用方退回 .cmd 启动器。 */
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

  console.log('1/5 构建项目…')
  runPnpm(['build'])

  console.log('2/5 复制 Electron 运行时…')
  await rm(outDir, { recursive: true, force: true })
  await mkdir(releaseRoot, { recursive: true })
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
  await cp(join(projectRoot, 'dist'), join(appDir, 'dist'), { recursive: true })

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

  // 双击启动器：Electron 默认用户目录在本机会崩，且双击无法附带命令行参数，
  // 所以用一个 WinExe 启动器带参数拉起 FolioMind-core.exe。
  console.log('4/5 生成双击启动器（FolioMind.exe）…')
  const launcherSource = join(outDir, 'Launcher.cs')
  await writeFile(launcherSource, LAUNCHER_SOURCE, 'utf8')
  const appIcon = join(outDir, 'app.ico')
  // 启动器默认没有图标；从 Electron 运行时提取图标嵌入，避免显示空白/通用图标。
  const iconScript = `Add-Type -AssemblyName System.Drawing; $i=[System.Drawing.Icon]::ExtractAssociatedIcon('${coreExe}'); if ($i) { $s=[System.IO.File]::Create('${appIcon}'); $i.Save($s); $s.Close() }`
  const iconResult = spawnSync('powershell', ['-NoProfile', '-Command', iconScript], { encoding: 'utf8' })
  const iconArgs = iconResult.status === 0 && existsSync(appIcon) ? [`/win32icon:${appIcon}`] : []
  if (iconArgs.length === 0) console.warn('   未能提取图标，启动器将使用默认图标')

  const csc = findCsc()
  let launcherBuilt = false
  if (csc) {
    const compile = spawnSync(csc, ['/nologo', '/target:winexe', ...iconArgs, `/out:${appExe}`, launcherSource], {
      encoding: 'utf8',
    })
    launcherBuilt = compile.status === 0 && existsSync(appExe)
    if (!launcherBuilt) {
      console.warn(`   启动器编译失败：${(compile.stderr ?? compile.stdout ?? '').trim()}`)
    }
  } else {
    console.warn('   未找到 csc.exe（.NET Framework），退回 .cmd 启动器')
  }
  if (!launcherBuilt) await rename(coreExe, appExe)

  // 只有找不到 C# 编译器时才回退 .cmd；正常情况双击 FolioMind.exe 即可。
  if (!launcherBuilt) {
    const fallback = join(outDir, '启动 FolioMind.cmd')
    const fallbackBody = [
      '@echo off',
      'rem Fallback launcher (no C# compiler found).',
      'cd /d "%~dp0"',
      'if not exist "%~dp0userdata" mkdir "%~dp0userdata"',
      'start "" "FolioMind.exe" --no-sandbox --disable-gpu --enable-logging --user-data-dir="%~dp0userdata"',
      '',
    ].join('\r\n')
    await writeFile(fallback, fallbackBody, 'ascii')
  } else {
    await rm(launcherSource, { force: true })
  }

  const readme = join(outDir, '运行说明.txt')
  const readmeBody = [
    'FolioMind Demo 运行说明',
    '',
    '1. 双击「FolioMind.exe」启动（启动器会自动带参数拉起 FolioMind-core.exe）。',
    '2. 不要移动或删除 FolioMind-core.exe；数据与日志在程序目录下的 userdata 文件夹。',
    '3. 如果仍无窗口：在该目录打开 cmd，执行以下命令并把输出发给开发者：',
    '   FolioMind.exe --no-sandbox --disable-gpu --enable-logging --user-data-dir="%CD%\\userdata" > run.log 2>&1',
    '4. 启动日志：程序目录\\userdata\\startup.log',
    '',
  ].join('\r\n')
  await writeFile(readme, `\uFEFF${readmeBody}`, 'utf8')

  if (process.argv.includes('--skip-smoke')) {
    console.log('4/5 跳过冒烟：当前会话无法启动 Electron GUI，需在桌面会话双击验证')
  } else {
    console.log('4/5 冒烟启动（FOLIOMIND_SMOKE=1）…')
    await rm(smokeLog, { force: true })
    const smoke = spawnSync(coreExe, [
      '--no-sandbox',
      '--disable-gpu',
      `--user-data-dir=${join(outDir, 'userdata')}`,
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
  await rm(zipPath, { force: true })
  run('powershell', [
    '-NoProfile',
    '-Command',
    `Compress-Archive -Path '${outDir}\\*' -DestinationPath '${zipPath}' -Force`,
  ])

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
