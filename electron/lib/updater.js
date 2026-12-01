'use strict';

const { app } = require('electron');
const { compareVersions, truncate } = require('./util');

function currentVersion() {
  try {
    return app.getVersion();
  } catch {
    return '1.0.0';
  }
}

/**
 * 通过 GitHub Releases API 检查最新发行版并与本地版本比较。
 * 仓库尚未创建时返回 unconfigured / error，不会阻断应用。
 */
async function checkForUpdate(repo, { timeoutMs = 12000 } = {}) {
  const current = currentVersion();
  const target = String(repo || '').trim();
  if (!target || /YOUR_GITHUB_NAME/i.test(target)) {
    return { status: 'unconfigured', current, message: '尚未配置 GitHub 仓库（设置 → 更新）' };
  }
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(target)) {
    return { status: 'error', current, message: '仓库格式应为 owner/repo' };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`https://api.github.com/repos/${target}/releases/latest`, {
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': 'WenchenSSH-Desktop',
        'X-GitHub-Api-Version': '2022-11-28',
      },
      signal: controller.signal,
    });
    if (res.status === 404) {
      return { status: 'error', current, message: '仓库或发行版不存在（可能尚未创建 Releases）' };
    }
    if (res.status === 403 || res.status === 429) {
      return { status: 'error', current, message: 'GitHub API 请求受限，请稍后重试' };
    }
    if (!res.ok) {
      return { status: 'error', current, message: `GitHub 返回 HTTP ${res.status}` };
    }
    const rel = await res.json();
    const latest = String(rel.tag_name || rel.name || '').replace(/^v/i, '');
    if (!latest) return { status: 'error', current, message: '发行版信息缺少版本号' };
    const hasUpdate = compareVersions(latest, current) > 0;
    const assets = Array.isArray(rel.assets) ? rel.assets : [];
    const asset =
      assets.find((a) => /\.exe$/i.test(a.name || '') && !/\.blockmap$/i.test(a.name || '')) ||
      assets.find((a) => /\.exe$/i.test(a.name || '')) ||
      null;
    // 增量更新补丁包（zip，退出后覆盖应用文件）；存在时优先提供补丁下载
    const patch = assets.find((a) => /\.zip$/i.test(a.name || '') && !/source|\.map/i.test(a.name || '')) || null;
    return {
      status: hasUpdate ? 'available' : 'latest',
      current,
      latest,
      name: truncate(rel.name || rel.tag_name || '', 120),
      notes: String(rel.body || '').slice(0, 6000),
      url: rel.html_url || `https://github.com/${target}/releases`,
      asset: asset ? { name: asset.name, size: asset.size, url: asset.browser_download_url } : null,
      patchAsset: patch ? { name: patch.name, size: patch.size, url: patch.browser_download_url } : null,
      publishedAt: rel.published_at || '',
      prerelease: Boolean(rel.prerelease),
      repo: target,
    };
  } catch (err) {
    return {
      status: 'error',
      current,
      message: err.name === 'AbortError' ? '检查更新超时' : '网络错误，无法访问 GitHub',
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 下载安装包到本地（HTTP/1.1 + 跟随 302 跳转 + 重试），返回本地路径。
 * 不用全局 fetch：GitHub 下载会走 HTTP/2，部分网络环境下会被重置。
 */
function downloadInstaller(url, destPath, onProgress) {
  const fs = require('node:fs');
  const path = require('node:path');
  const https = require('node:https');

  fs.mkdirSync(path.dirname(destPath), { recursive: true });

  const once = (target, redirects = 0) =>
    new Promise((resolve, reject) => {
      if (redirects > 6) {
        reject(new Error('下载重定向过多'));
        return;
      }
      const req = https.get(
        target,
        {
          headers: {
            'User-Agent': 'WenchenSSH-Desktop',
            Accept: 'application/octet-stream',
          },
          timeout: 12000,
        },
        (res) => {
          const status = res.statusCode || 0;
          if (status >= 300 && status < 400 && res.headers.location) {
            res.resume();
            const next = new URL(res.headers.location, target).toString();
            resolve(once(next, redirects + 1));
            return;
          }
          if (status !== 200) {
            res.resume();
            reject(new Error('下载失败：HTTP ' + status));
            return;
          }
          const total = Number(res.headers['content-length'] || 0);
          const file = fs.createWriteStream(destPath);
          let received = 0;
          res.on('data', (chunk) => {
            received += chunk.length;
            if (typeof onProgress === 'function') onProgress({ received, total });
          });
          res.pipe(file);
          file.on('finish', () => file.close(() => resolve(destPath)));
          file.on('error', reject);
          res.on('aborted', () => reject(new Error('下载连接被中断')));
        }
      );
      req.on('timeout', () => req.destroy(new Error('下载超时')));
      req.on('error', reject);
    });

  return (async () => {
    // 国内直连 GitHub 常超时或返回 504：内置 2 个公开免费加速代理优先轮询，
    // 任一代理失败（含 504 / 超时 / 连接重置）立即切换下一个，最后直连兜底
    const candidates = [
      'https://ghfast.top/' + url, // 加速代理 1
      'https://gh-proxy.com/' + url, // 加速代理 2
      url, // 直连兜底
    ];
    let lastError = null;
    for (const candidate of candidates) {
      try {
        return await once(candidate);
      } catch (err) {
        lastError = err;
      }
    }
    throw lastError;
  })();
}

/** 更新过程日志文件（辅助脚本写入，便于真机诊断） */
function updateLogPath() {
  const path = require('node:path');
  const dir = path.join(app.getPath('temp'), 'wenchen-ssh-updates');
  try {
    require('node:fs').mkdirSync(dir, { recursive: true });
  } catch {}
  return path.join(dir, 'update.log');
}

/** 以 UTF-8 BOM 写 PowerShell 脚本：无 BOM 时 PowerShell 5.1 按 ANSI 读取会破坏中文字符串 */
function writePs1(file, text) {
  const fs = require('node:fs');
  fs.writeFileSync(file, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(text, 'utf8')]));
}

function psQuote(s) {
  return "'" + String(s).replace(/'/g, "''") + "'";
}

/**
 * 让脚本在应用退出后仍能执行：
 * Electron/Chromium 退出时会连带终止本进程树内的后代进程（脚本写出来却从未跑起来），
 * 因此不直接 spawn，而是写一个 .cmd 包装并交给资源管理器（explorer）启动——
 * 新进程由系统外壳创建，不属于本进程树，主进程退出后仍继续完成安装/覆盖。
 */
function spawnDetachedPs(psFile) {
  const { spawn } = require('node:child_process');
  const fs = require('node:fs');
  const cmdFile = String(psFile).replace(/\.ps1$/i, '.cmd');
  fs.writeFileSync(
    cmdFile,
    '@echo off\r\npowershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "' + String(psFile) + '"\r\n',
    'utf8'
  );
  const child = spawn('explorer.exe', [cmdFile], { detached: true, stdio: 'ignore', windowsHide: true });
  child.unref();
  return child;
}

/**
 * 全量更新：写入"退出后安装"辅助脚本并退出应用。
 * 关键点——安装程序必须在应用完全退出后才启动：NSIS 静默安装会立刻覆盖
 * 文谶 SSH 工作台.exe 等被本进程占用的文件，应用存活时安装必然失败（历史"老毛病"）。
 */
let installing = false;
async function installUpdate(installerPath) {
  const { spawn } = require('node:child_process');
  const fs = require('node:fs');
  const path = require('node:path');
  if (!fs.existsSync(installerPath)) throw new Error('安装包不存在，请重新下载');
  if (installing) throw new Error('安装程序正在启动中，请稍候');
  installing = true;
  try {
    const exe = process.execPath;
    const logFile = updateLogPath();
    const ps1Path = path.join(path.dirname(logFile), 'install-update.ps1');
    const script = [
      `$ErrorActionPreference = 'Continue'`,
      `function Log($m) { try { Add-Content -LiteralPath ${psQuote(logFile)} -Value ((Get-Date).ToString('yyyy-MM-dd HH:mm:ss') + '  ' + $m) -Encoding UTF8 } catch {} }`,
      `Log '=== 全量更新开始（等待应用退出）==='`,
      `$deadline = (Get-Date).AddMinutes(30)`,
      `while ((Get-Date) -lt $deadline -and (Get-Process -Id ${Number(process.pid)} -ErrorAction SilentlyContinue)) { Start-Sleep -Milliseconds 500 }`,
      // 应用退出后等待文件句柄释放，再进行安装
      `Start-Sleep -Seconds 3`,
      `Log '应用已退出，启动安装程序（静默）'`,
      `$ok = $false`,
      `for ($i = 1; $i -le 5; $i++) {`,
      `  try {`,
      `    $p = Start-Process -FilePath ${psQuote(installerPath)} -ArgumentList '/S','--updated' -Wait -PassThru -ErrorAction Stop`,
      `    Log ('第 ' + $i + ' 次安装结束，退出码 ' + $p.ExitCode)`,
      `    if ($p.ExitCode -eq 0) { $ok = $true; break }`,
      `  } catch { Log ('第 ' + $i + ' 次安装异常：' + $_.Exception.Message) }`,
      `  Start-Sleep -Seconds 4`,
      `}`,
      // 静默安装失败时（常见于安装目录需要管理员权限）改用提权方式重试一次
      `if (-not $ok) {`,
      `  try {`,
      `    Log '静默安装未成功，尝试以管理员权限运行'`,
      `    $p2 = Start-Process -FilePath ${psQuote(installerPath)} -ArgumentList '/S','--updated' -Verb RunAs -PassThru -ErrorAction Stop`,
      `    $p2.WaitForExit(600000) | Out-Null`,
      `    Log ('提权安装退出码 ' + $p2.ExitCode)`,
      `    if ($p2.ExitCode -eq 0) { $ok = $true }`,
      `  } catch { Log ('提权安装失败：' + $_.Exception.Message) }`,
      `}`,
      `Log $(if ($ok) { '=== 安装成功，重新启动应用 ===' } else { '=== 安装失败，重新启动旧版本 ===' })`,
      `try { Start-Process -FilePath ${psQuote(exe)} -WindowStyle Hidden } catch { Log ('启动应用失败：' + $_.Exception.Message) }`,
    ].join('\r\n');
    try {
      writePs1(ps1Path, script);
    } catch (err) {
      throw new Error('无法写入更新脚本：' + err.message);
    }
    spawnDetachedPs(ps1Path);
    // 辅助进程已就绪，主动退出以便其开始安装
    setTimeout(() => app.quit(), 800);
    return { started: true, mode: 'after-exit' };
  } catch (err) {
    const code = (err && (err.code || err.message)) || '未知错误';
    const e = new Error('无法准备安装程序（' + code + '），请稍后重试或手动运行安装包：' + installerPath);
    e.path = installerPath;
    throw e;
  } finally {
    installing = false;
  }
}

/**
 * 增量更新：下载 zip 补丁包（与全量安装包同一下载通道，含加速代理轮询）。
 * 返回本地路径；调用方可用 schedulePatchApply 注册"退出后覆盖"。
 */
function downloadPatch(asset, onProgress) {
  const url = asset && asset.url;
  if (!url) return Promise.reject(new Error('未找到补丁包'));
  const path = require('node:path');
  const fileName = String(asset.name || 'patch.zip').replace(/[^\w.\-]/g, '_');
  const dest = path.join(app.getPath('temp'), 'wenchen-ssh-updates', fileName);
  return downloadInstaller(url, dest, onProgress).then(() => {
    // 校验 zip 文件头（PK），防止下载到错误页面
    const fs = require('node:fs');
    const fd = fs.openSync(dest, 'r');
    const head = Buffer.alloc(2);
    fs.readSync(fd, head, 0, 2, 0);
    fs.closeSync(fd);
    if (head.toString('utf8') !== 'PK') {
      try {
        fs.unlinkSync(dest);
      } catch {}
      throw new Error('补丁包校验失败，请改用完整安装包更新');
    }
    return { path: dest, name: fileName };
  });
}

/** 补丁应用结果标记（应用启动时读取：ok 静默清理 / fail 提示改用完整安装包） */
function patchFlagPaths() {
  const path = require('node:path');
  const updatesDir = path.join(app.getPath('temp'), 'wenchen-ssh-updates');
  return {
    ok: path.join(updatesDir, 'patch-ok.flag'),
    fail: path.join(updatesDir, 'patch-fail.flag'),
    pending: path.join(updatesDir, 'patch-pending.flag'),
  };
}

/**
 * 生成补丁应用脚本（供 schedulePatchApply 与验证共用）：
 * 等待本应用退出 → 目标目录可写预检 → 解压到 staging（重试）→ 识别包结构
 * → robocopy 覆盖到正确目录（重试）→ 校验 app.asar 确实被替换 → 写 ok/fail 标记 → 启动应用。
 *
 * 关键点：补丁 zip 有两种合法结构——
 *   a) 带 `resources/` 前缀（新打包方式）：直接覆盖安装根目录；
 *   b) `resources` 内容平铺在压缩包根（早期 zip，如 v1.1.0–v1.1.2）：必须覆盖到 安装目录\resources，
 *      否则 app.asar 会散落在安装根目录，文件名对了但 Electron 读的还是旧的，
 *      表现就是「提示补丁应用成功、版本却没变」（历史 bug）。
 * 权限不足会写成 PERM 前缀，前端据此提示"用管理员运行或改用完整安装包"。
 */
function buildPatchScript({ zipPath, targetDir, exePath, pid, okFile, failFile, stagingDir, logFile }) {
  const q = psQuote;
  const logTarget = logFile || require('node:path').join(require('node:path').dirname(okFile), 'update.log');
  const lines = [
    `$ErrorActionPreference = 'Continue'`,
    `function Log($m) { try { Add-Content -LiteralPath ${q(logTarget)} -Value ((Get-Date).ToString('yyyy-MM-dd HH:mm:ss') + '  ' + $m) -Encoding UTF8 } catch {} }`,
    `Log '=== 增量补丁开始（等待应用退出）==='`,
    `$deadline = (Get-Date).AddMinutes(30)`,
    `while ((Get-Date) -lt $deadline -and (Get-Process -Id ${Number(pid)} -ErrorAction SilentlyContinue)) { Start-Sleep -Milliseconds 500 }`,
    // 应用退出后等待句柄释放
    `Start-Sleep -Seconds 3`,
    `Log '应用已退出，开始应用补丁'`,
    `$err = ''`,
    // 0) 目标目录可写预检：安装到 Program Files 等受保护目录时增量更新必定失败，需提前识别
    `try {`,
    `  $probe = Join-Path ${q(targetDir)} ('.wc-write-test-' + [guid]::NewGuid().ToString('N') + '.tmp')`,
    `  Set-Content -LiteralPath $probe -Value 'x' -Encoding ASCII -ErrorAction Stop`,
    `  Remove-Item -LiteralPath $probe -Force -ErrorAction SilentlyContinue`,
    `  Log '目标目录可写预检通过'`,
    `} catch {`,
    `  $err = 'PERM:安装目录不可写（' + ${q(targetDir)} + '），请以管理员身份运行应用后重试，或改用完整安装包'`,
    `  Log $err`,
    `}`,
    // 1) 解压到 staging
    `if ($err -eq '') {`,
    `  for ($i = 1; $i -le 5; $i++) {`,
    `    try {`,
    `      if (Test-Path -LiteralPath ${q(stagingDir)}) { Remove-Item -LiteralPath ${q(stagingDir)} -Recurse -Force -ErrorAction SilentlyContinue }`,
    `      Expand-Archive -LiteralPath ${q(zipPath)} -DestinationPath ${q(stagingDir)} -Force -ErrorAction Stop`,
    `      $err = ''; Log ('解压成功（第 ' + $i + ' 次）'); break`,
    `    } catch { $err = '解压失败：' + $_.Exception.Message; Log $err; Start-Sleep -Seconds 2 }`,
    `  }`,
    `}`,
    // 2) 校验解压结果，避免空包覆盖后"版本没变"
    `if ($err -eq '') {`,
    `  $count = (Get-ChildItem -LiteralPath ${q(stagingDir)} -Recurse -File -ErrorAction SilentlyContinue | Measure-Object).Count`,
    `  if (-not $count) { $err = '补丁包内容为空，请改用完整安装包' }`,
    `  else { Log ('解压文件数：' + $count) }`,
    `}`,
    // 3) 识别包结构，决定覆盖目标（这一步是历史 bug 的修复点）
    `$src = ${q(stagingDir)}`,
    `$dest = ${q(targetDir)}`,
    `$destAsar = Join-Path ${q(targetDir)} 'resources\\app.asar'`,
    `$srcAsar = ''`,
    `if ($err -eq '') {`,
    `  $nested = Join-Path ${q(stagingDir)} 'resources\\app.asar'`,
    `  $flat = Join-Path ${q(stagingDir)} 'app.asar'`,
    `  if (Test-Path -LiteralPath $nested) {`,
    `    $srcAsar = $nested`,
    `    Log '补丁结构：含 resources 前缀，覆盖安装根目录'`,
    `  } elseif (Test-Path -LiteralPath $flat) {`,
    `    $dest = Join-Path ${q(targetDir)} 'resources'`,
    `    $destAsar = Join-Path $dest 'app.asar'`,
    `    $srcAsar = $flat`,
    `    Log '补丁结构：resources 内容平铺，覆盖到 安装目录\\resources'`,
    `  } elseif (Test-Path -LiteralPath (Join-Path ${q(stagingDir)} 'resources.pak')) {`,
    `    $srcAsar = Join-Path ${q(stagingDir)} 'resources\\app.asar'`,
    `    Log '补丁结构：完整程序目录，覆盖安装根目录'`,
    `  } else {`,
    `    $err = '补丁包结构无法识别（缺少 app.asar），请改用完整安装包'`,
    `    Log $err`,
    `  }`,
    `}`,
    // 4) robocopy 覆盖（>=8 视为失败；带重试）
    `if ($err -eq '') {`,
    `  Log ('覆盖目标：' + $dest)`,
    `  for ($i = 1; $i -le 5; $i++) {`,
    `    robocopy $src $dest /E /R:3 /W:2 /NFL /NDL /NJH /NJS /nc /ns /np | Out-Null`,
    `    $code = $LASTEXITCODE`,
    `    Log ('robocopy 第 ' + $i + ' 次退出码 ' + $code)`,
    `    if ($code -lt 8) { $err = ''; break }`,
    `    $err = '文件覆盖失败（robocopy 退出码 ' + $code + '），可能被系统安全组件或运行中的程序占用'`,
    `    Start-Sleep -Seconds 3`,
    `  }`,
    `}`,
    // 5) 校验 app.asar 真的被替换（防止"看似成功、版本没变"）
    `if ($err -eq '') {`,
    `  try {`,
    `    if (-not (Test-Path -LiteralPath $destAsar)) {`,
    `      $err = '覆盖后未找到 ' + $destAsar + '，补丁未生效，请改用完整安装包'`,
    `    } elseif ($srcAsar -and (Test-Path -LiteralPath $srcAsar)) {`,
    `      $srcLen = (Get-Item -LiteralPath $srcAsar).Length`,
    `      $dstLen = (Get-Item -LiteralPath $destAsar).Length`,
    `      Log ('app.asar 大小 源=' + $srcLen + ' 目标=' + $dstLen)`,
    `      if ($srcLen -ne $dstLen) { $err = 'app.asar 覆盖后大小不一致（' + $dstLen + ' ≠ ' + $srcLen + '），补丁未生效' }`,
    `    }`,
    `  } catch { $err = '补丁校验异常：' + $_.Exception.Message }`,
    `  if ($err -ne '') { Log $err }`,
    `}`,
    // 6) 清理历史补丁散落在安装根目录的 app.asar（旧包结构留下的垃圾，仅在标准安装结构下处理）
    `if ($err -eq '') {`,
    `  try {`,
    `    $rootAsar = Join-Path ${q(targetDir)} 'app.asar'`,
    `    $rootUnpacked = Join-Path ${q(targetDir)} 'app.asar.unpacked'`,
    `    if ((Test-Path -LiteralPath (Join-Path ${q(targetDir)} 'resources\\app.asar')) -and (Test-Path -LiteralPath $rootAsar)) {`,
    `      Remove-Item -LiteralPath $rootAsar -Force -ErrorAction SilentlyContinue`,
    `      if (Test-Path -LiteralPath $rootUnpacked) { Remove-Item -LiteralPath $rootUnpacked -Recurse -Force -ErrorAction SilentlyContinue }`,
    `      Log '已清理安装根目录下的历史残留 app.asar'`,
    `    }`,
    `  } catch {}`,
    `}`,
    // 7) 结果标记先于启动写入
    `if ($err -eq '') {`,
    `  try { New-Item -ItemType File -Force -Path ${q(okFile)} | Out-Null; Remove-Item -LiteralPath ${q(failFile)} -Force -ErrorAction SilentlyContinue } catch {}`,
    `  Log '=== 补丁应用成功 ==='`,
    `} else {`,
    `  try { Set-Content -LiteralPath ${q(failFile)} -Value $err -Encoding UTF8 } catch {}`,
    `  Log ('=== 补丁应用失败：' + $err + ' ===')`,
    `}`,
    `try { Remove-Item -LiteralPath ${q(stagingDir)} -Recurse -Force -ErrorAction SilentlyContinue } catch {}`,
    `try { Start-Process -FilePath ${q(exePath)} -WindowStyle Hidden } catch { Log ('启动应用失败：' + $_.Exception.Message) }`,
  ];
  return lines.join('\r\n');
}

/**
 * 注册"退出后应用补丁"：辅助进程等待本应用退出后执行脚本覆盖安装目录并重启应用。
 * expectedVersion 写入 pending 标记，应用重启后据此确认版本真的变了。
 * 仅正式安装环境执行（开发模式直接返回，避免覆盖运行时依赖）。
 */
function schedulePatchApply(zipPath, expectedVersion) {
  if (!app.isPackaged) return { scheduled: false, reason: 'dev' };
  const { spawn } = require('node:child_process');
  const fs = require('node:fs');
  const path = require('node:path');
  const exe = process.execPath;
  const targetDir = path.dirname(exe);
  const flags = patchFlagPaths();
  const updatesDir = path.dirname(flags.ok);
  const stagingDir = path.join(updatesDir, 'patch-staging');
  const ps1Path = path.join(updatesDir, 'apply-patch.ps1');
  try {
    fs.mkdirSync(updatesDir, { recursive: true });
    fs.rmSync(flags.ok, { force: true });
    fs.rmSync(flags.fail, { force: true });
    fs.writeFileSync(
      flags.pending,
      JSON.stringify({ zip: zipPath, version: String(expectedVersion || ''), at: new Date().toISOString() }),
      'utf8'
    );
    writePs1(
      ps1Path,
      buildPatchScript({
        zipPath,
        targetDir,
        exePath: exe,
        pid: process.pid,
        okFile: flags.ok,
        failFile: flags.fail,
        stagingDir,
        logFile: updateLogPath(),
      })
    );
  } catch (err) {
    return { scheduled: false, reason: err.message };
  }
  spawnDetachedPs(ps1Path);
  return { scheduled: true, flags };
}

module.exports = {
  checkForUpdate,
  currentVersion,
  downloadInstaller,
  installUpdate,
  downloadPatch,
  schedulePatchApply,
  patchFlagPaths,
  buildPatchScript,
};
