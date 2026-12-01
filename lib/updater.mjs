import fs from 'node:fs/promises';
import { createWriteStream, createReadStream } from 'node:fs';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const DEFAULT_REPO = 'jiuyang5354/tenon-workbench';

const ALLOWED_DOWNLOAD_HOSTS = new Set([
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
  'github-releases.githubusercontent.com',
]);

async function renameWithRetry(src, dest, maxAttempts = 6) {
  let lastErr = null;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      await fs.rename(src, dest);
      return;
    } catch (err) {
      lastErr = err;
      const retryable = err && (err.code === 'EPERM' || err.code === 'EBUSY' || err.code === 'EACCES' || err.code === 'EEXIST');
      if (!retryable || attempt === maxAttempts - 1) break;
      if (err.code === 'EEXIST' || err.code === 'EPERM') {
        await fs.unlink(dest).catch(() => {});
      }
      await new Promise((r) => setTimeout(r, 80 * (attempt + 1)));
    }
  }
  throw lastErr;
}

function writeChunkWithBackpressure(stream, buf) {
  return new Promise((resolve, reject) => {
    const onErr = (err) => {
      cleanup();
      reject(err);
    };
    const onDrain = () => {
      cleanup();
      resolve();
    };
    const cleanup = () => {
      stream.removeListener('error', onErr);
      stream.removeListener('drain', onDrain);
    };
    stream.once('error', onErr);
    if (stream.write(buf)) {
      cleanup();
      resolve();
    } else {
      stream.once('drain', onDrain);
    }
  });
}

function destroyStreamAndWait(stream) {
  if (!stream || stream.closed || stream.destroyed) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => resolve();
    stream.once('close', done);
    stream.once('error', done);
    try {
      stream.destroy();
    } catch {
      resolve();
    }
  });
}

/**
 * Compares two SemVer strings (e.g. "v1.2.0" vs "1.1.9").
 * Returns 1 if a > b, -1 if a < b, 0 if equal.
 */
export function compareSemver(a = '0.0.0', b = '0.0.0') {
  const parse = (v) => {
    const clean = String(v || '').trim().replace(/^v/i, '');
    const [core, pre = ''] = clean.split('-', 2);
    const nums = core.split('.').map((n) => {
      const parsed = Number.parseInt(n, 10);
      return Number.isFinite(parsed) ? parsed : 0;
    });
    while (nums.length < 3) nums.push(0);
    return { nums: nums.slice(0, 3), pre };
  };

  const pa = parse(a);
  const pb = parse(b);
  for (let i = 0; i < 3; i += 1) {
    if (pa.nums[i] > pb.nums[i]) return 1;
    if (pa.nums[i] < pb.nums[i]) return -1;
  }
  // Stable release > prerelease of same core version
  if (!pa.pre && pb.pre) return 1;
  if (pa.pre && !pb.pre) return -1;
  if (pa.pre !== pb.pre) return pa.pre > pb.pre ? 1 : -1;
  return 0;
}

export function isAllowedDownloadUrl(urlStr, repo = DEFAULT_REPO) {
  let parsed;
  try {
    parsed = new URL(String(urlStr || '').trim());
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:') return false;
  const host = parsed.hostname.toLowerCase();
  if (!ALLOWED_DOWNLOAD_HOSTS.has(host)) return false;
  if (host === 'github.com') {
    const normPath = parsed.pathname.toLowerCase();
    if (!normPath.startsWith(`/${repo.toLowerCase()}/releases/`)) return false;
  }
  return true;
}

export function normalizeSha256(raw = '') {
  const clean = String(raw || '')
    .trim()
    .replace(/^sha256:/i, '')
    .toLowerCase();
  return /^[0-9a-f]{64}$/.test(clean) ? clean : '';
}

export function parseSha256Sums(text = '', assetName = '') {
  const raw = String(text || '').trim();
  if (!raw) return '';
  const direct = normalizeSha256(raw.split(/\s+/)[0] || '');
  const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length === 1 && direct && lines[0].split(/\s+/).length === 1) {
    return direct;
  }
  const targetLower = path.basename(String(assetName || '')).toLowerCase();
  for (const line of lines) {
    const stdMatch = /^(?:sha256:)?([0-9a-fA-F]{64})\s+\*?(.+)$/i.exec(line);
    if (stdMatch) {
      const candidateName = path.basename(stdMatch[2].trim()).toLowerCase();
      if (!targetLower || candidateName === targetLower) {
        return stdMatch[1].toLowerCase();
      }
      continue;
    }
    const bsdMatch = /^SHA256\s*\((.+)\)\s*=\s*([0-9a-fA-F]{64})$/i.exec(line);
    if (bsdMatch) {
      const candidateName = path.basename(bsdMatch[1].trim()).toLowerCase();
      if (!targetLower || candidateName === targetLower) {
        return bsdMatch[2].toLowerCase();
      }
    }
  }
  return '';
}

async function computeFileSha256(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

export async function readCurrentAppVersion(rootDir = path.resolve(__dirname, '..')) {
  try {
    const raw = await fs.readFile(path.join(rootDir, 'package.json'), 'utf8');
    const pkg = JSON.parse(raw);
    return String(pkg.version || '1.0.0').trim();
  } catch {
    return '1.0.0';
  }
}

export function selectPlatformAsset(assets = [], platform = process.platform) {
  if (!Array.isArray(assets) || assets.length === 0) return null;
  if (platform === 'win32') {
    return (
      assets.find((a) => /setup.*\.exe$/i.test(a.name || '')) ||
      assets.find((a) => /\.exe$/i.test(a.name || '')) ||
      assets.find((a) => /\.msi$/i.test(a.name || '')) ||
      null
    );
  }
  if (platform === 'darwin') {
    return assets.find((a) => /\.dmg$/i.test(a.name || '')) || null;
  }
  return assets.find((a) => /\.AppImage$/i.test(a.name || '')) || null;
}

/**
 * Self-contained update manager supporting GitHub Releases checks, safe installer download
 * with live byte progress, and Windows Setup .exe handoff.
 */
export class UpdateManager {
  constructor(options = {}) {
    this.repo = options.repo || DEFAULT_REPO;
    this.runtime = options.runtime || (process.versions?.electron ? 'electron' : 'node-web');
    this.platform = options.platform || process.platform;
    this.currentVersion = options.currentVersion || '1.0.0';
    this.rootDir = options.rootDir || path.resolve(__dirname, '..');
    this.apiBase = (options.apiBase || 'https://api.github.com').replace(/\/+$/, '');
    this.onRequestQuit = typeof options.onRequestQuit === 'function' ? options.onRequestQuit : null;
    this.downloadDir = options.downloadDir
      || process.env.TENON_UPDATE_DIR
      || path.join(os.tmpdir(), 'tenon-updates');
    this.fetchImpl = options.fetchImpl || globalThis.fetch;

    this.lastCheck = null;
    this.downloadState = {
      state: 'idle', // idle | downloading | downloaded | error
      progress: 0,
      downloadedBytes: 0,
      totalBytes: 0,
      assetName: '',
      filePath: '',
      version: '',
      sha256: null,
      verifiedSha256: false,
      error: null,
    };
    this.activeAbort = null;
    this._activeDownloadToken = null;
    this._fsQueue = Promise.resolve();
  }

  _withFsLock(fn) {
    const next = this._fsQueue.catch(() => {}).then(fn);
    this._fsQueue = next.catch(() => {});
    return next;
  }

  async init() {
    if (!this.currentVersion || this.currentVersion === '0.0.0') {
      this.currentVersion = await readCurrentAppVersion(this.rootDir);
    }
  }

  cancelDownload() {
    this._activeDownloadToken = null;
    if (this.activeAbort) {
      try { this.activeAbort.abort(); } catch { /* ignore */ }
      this.activeAbort = null;
    }
    if (this.downloadState.state === 'downloading') {
      this.downloadState = {
        ...this.downloadState,
        state: 'error',
        verifiedSha256: false,
        error: '下载已取消',
      };
    }
  }

  getInfo() {
    return {
      appName: 'TENON（榫）',
      currentVersion: this.currentVersion,
      repo: this.repo,
      repoUrl: `https://github.com/${this.repo}`,
      releasesUrl: `https://github.com/${this.repo}/releases`,
      runtime: this.runtime,
      isDesktopApp: this.runtime === 'electron',
      platform: this.platform,
      arch: process.arch,
      nodeVersion: process.version,
      electronVersion: process.versions?.electron || null,
      lastCheck: this.lastCheck,
      download: { ...this.downloadState },
    };
  }

  async checkForUpdates() {
    const checkedAt = new Date().toISOString();
    const headers = {
      Accept: 'application/vnd.github+json',
      'User-Agent': `TENON-Workbench/${this.currentVersion}`,
    };

    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 12_000);
    try {
      const latestUrl = `${this.apiBase}/repos/${this.repo}/releases/latest`;
      const res = await this.fetchImpl(latestUrl, { headers, signal: ctrl.signal });

      // If no published Release exists yet (HTTP 404), gracefully check tags
      if (res.status === 404) {
        const tagsRes = await this.fetchImpl(`${this.apiBase}/repos/${this.repo}/tags?per_page=5`, {
          headers,
          signal: ctrl.signal,
        });
        if (tagsRes.ok) {
          const tags = await tagsRes.json().catch(() => []);
          const topTag = Array.isArray(tags) && tags[0]?.name ? String(tags[0].name) : '';
          const latestVersion = topTag ? topTag.replace(/^v/i, '') : this.currentVersion;
          const hasUpdate = Boolean(topTag) && compareSemver(latestVersion, this.currentVersion) > 0;
          const result = {
            ok: true,
            checkedAt,
            currentVersion: this.currentVersion,
            latestVersion,
            hasUpdate,
            source: topTag ? 'github-tag' : 'no-release-yet',
            releaseName: topTag ? `TENON ${topTag}` : `TENON v${this.currentVersion}`,
            releaseNotes: topTag
              ? `检测到远端版本标签 ${topTag}，可前往 GitHub 查看更新说明。`
              : '远端仓库尚未发布新版 Release，当前已为最新开发构建。',
            publishedAt: null,
            releaseUrl: `https://github.com/${this.repo}/releases`,
            downloadUrl: null,
            assetName: null,
            assetSize: 0,
            error: null,
          };
          this.lastCheck = result;
          return result;
        }
      }

      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        const rateLimited = res.status === 403 && /rate limit/i.test(errText);
        const result = {
          ok: false,
          checkedAt,
          currentVersion: this.currentVersion,
          latestVersion: null,
          hasUpdate: false,
          source: 'github-release',
          releaseUrl: `https://github.com/${this.repo}/releases`,
          downloadUrl: null,
          assetName: null,
          assetSize: 0,
          error: rateLimited
            ? 'GitHub API 访问频次已达本机限额，请稍后再试或直接打开发布页查看。'
            : `检测更新失败 (HTTP ${res.status})：${errText.slice(0, 160)}`,
        };
        this.lastCheck = result;
        return result;
      }

      const rel = await res.json();
      const rawTag = String(rel.tag_name || rel.name || '').trim();
      const latestVersion = rawTag.replace(/^v/i, '') || this.currentVersion;
      const hasUpdate = compareSemver(latestVersion, this.currentVersion) > 0;
      const assets = Array.isArray(rel.assets) ? rel.assets : [];
      const asset = selectPlatformAsset(assets, this.platform);
      const assetSha256 = normalizeSha256(asset?.digest || '');
      const checksumAsset = asset
        ? assets.find(
            (a) =>
              String(a?.name || '').toLowerCase() === `${String(asset.name).toLowerCase()}.sha256` ||
              /^sha256sums(\.txt)?$/i.test(String(a?.name || ''))
          )
        : null;

      const result = {
        ok: true,
        checkedAt,
        currentVersion: this.currentVersion,
        latestVersion,
        hasUpdate,
        source: 'github-release',
        releaseName: rel.name || `TENON v${latestVersion}`,
        releaseNotes: String(rel.body || '').trim(),
        publishedAt: rel.published_at || null,
        releaseUrl: rel.html_url || `https://github.com/${this.repo}/releases`,
        downloadUrl: asset?.browser_download_url || null,
        assetName: asset?.name || null,
        assetSize: Number(asset?.size) || 0,
        assetSha256: assetSha256 || null,
        checksumUrl: checksumAsset?.browser_download_url || null,
        error: null,
      };
      this.lastCheck = result;
      return result;
    } catch (err) {
      const result = {
        ok: false,
        checkedAt,
        currentVersion: this.currentVersion,
        latestVersion: null,
        hasUpdate: false,
        source: 'network-error',
        releaseUrl: `https://github.com/${this.repo}/releases`,
        downloadUrl: null,
        assetName: null,
        assetSize: 0,
        error:
          err.name === 'AbortError'
            ? '连接 GitHub Releases 超时（超过 12s），请检查网络或代理设置后重试。'
            : `无法连接更新服务器：${err.message}`,
      };
      this.lastCheck = result;
      return result;
    } finally {
      clearTimeout(timer);
    }
  }

  async startDownload(explicitUrl = '', explicitName = '', explicitSha256 = '') {
    // Synchronously check & hold the single download slot BEFORE any await
    if (this._activeDownloadToken || this.downloadState.state === 'downloading') {
      return { ok: true, download: { ...this.downloadState } };
    }

    const url = String(explicitUrl || this.lastCheck?.downloadUrl || '').trim();
    if (!url) {
      throw new Error('当前发布版本未包含可直接下载的 Windows 安装包 (.exe)');
    }
    if (!isAllowedDownloadUrl(url, this.repo)) {
      throw new Error('安全拦截：仅允许从官方 GitHub Releases 域名下载更新安装包');
    }

    const rawName = String(explicitName || this.lastCheck?.assetName || 'TENON-Setup-Update.exe').trim();
    const safeName = path.basename(rawName).replace(/[^a-zA-Z0-9._-]/g, '_');
    if (!/\.(exe|msi|dmg|AppImage)$/i.test(safeName)) {
      throw new Error('安装包文件名后缀不受支持');
    }

    const rawExplicitSha = String(explicitSha256 || '').trim();
    const parsedExplicitSha = rawExplicitSha ? normalizeSha256(rawExplicitSha) : '';
    if (rawExplicitSha && !parsedExplicitSha) {
      throw new Error('提供的 expectedSha256 校验值格式无效（必须为 64 位十六进制 SHA-256）');
    }

    // Fail-closed: MUST have a trusted digest from the official Release metadata (asset.digest or SHA256SUMS).
    // Caller-supplied expectedSha256 is ONLY allowed as an additional consistency check and NEVER replaces Release digest.
    const isLastCheckUrl = Boolean(this.lastCheck?.downloadUrl && url === this.lastCheck.downloadUrl);
    const releaseSha256 = isLastCheckUrl ? normalizeSha256(this.lastCheck?.assetSha256 || '') : '';
    const checksumUrl = isLastCheckUrl && this.lastCheck?.checksumUrl
      ? String(this.lastCheck.checksumUrl)
      : '';
    if (!releaseSha256 && !checksumUrl) {
      throw new Error(
        '安全拦截：当前 Release 缺少官方可信 SHA-256 摘要（asset.digest 或 SHA256SUMS），已拒绝下载未签名校验的安装包'
      );
    }
    if (releaseSha256 && parsedExplicitSha && parsedExplicitSha !== releaseSha256) {
      throw new Error('安全拦截：请求提供的 expectedSha256 与官方 Release 摘要不一致，已拒绝下载');
    }

    const myToken = Symbol('tenon-update-download');
    const uniquePartId = crypto.randomBytes(6).toString('hex');
    const targetPath = path.join(this.downloadDir, safeName);
    const tmpPath = `${targetPath}.${process.pid}.${uniquePartId}.part`;

    const ctrl = new AbortController();
    this._activeDownloadToken = myToken;
    this.activeAbort = ctrl;
    const myState = {
      state: 'downloading',
      progress: 0,
      downloadedBytes: 0,
      totalBytes: Number(this.lastCheck?.assetSize) || 0,
      assetName: safeName,
      filePath: targetPath,
      version: this.lastCheck?.latestVersion || '',
      sha256: null,
      verifiedSha256: false,
      error: null,
    };
    this.downloadState = myState;
    const isCurrent = () => this._activeDownloadToken === myToken;

    // Kick off streaming download asynchronously so UI can poll `/api/update/status` smoothly
    (async () => {
      let outStream = null;
      let reader = null;
      try {
        await fs.mkdir(this.downloadDir, { recursive: true });

        let trustedSha256 = releaseSha256;
        if (!trustedSha256 && checksumUrl) {
          if (!isAllowedDownloadUrl(checksumUrl, this.repo)) {
            throw new Error('安全拦截：SHA256SUMS 校验文件地址不在官方 GitHub Releases 允许列表中');
          }
          const sumRes = await this.fetchImpl(checksumUrl, {
            headers: { 'User-Agent': `TENON-Workbench/${this.currentVersion}` },
            redirect: 'follow',
            signal: ctrl.signal,
          });
          if (!sumRes.ok || (sumRes.url && !isAllowedDownloadUrl(sumRes.url, this.repo))) {
            throw new Error(`安全拦截：无法获取官方 SHA256SUMS 校验清单 (HTTP ${sumRes.status})`);
          }
          const sumText = await sumRes.text();
          trustedSha256 = parseSha256Sums(sumText, safeName) || parseSha256Sums(sumText, rawName);
          if (!trustedSha256) {
            throw new Error('安全拦截：官方 SHA256SUMS 清单中未找到对应安装包的 SHA-256 摘要');
          }
        }
        if (!trustedSha256) {
          throw new Error('安全拦截：无法取得官方 Release 可信 SHA-256 摘要，已中止下载');
        }
        if (parsedExplicitSha && parsedExplicitSha !== trustedSha256) {
          throw new Error('安全拦截：请求提供的 expectedSha256 与官方 SHA256SUMS 摘要不一致，已中止下载');
        }

        const res = await this.fetchImpl(url, {
          headers: { 'User-Agent': `TENON-Workbench/${this.currentVersion}` },
          redirect: 'follow',
          signal: ctrl.signal,
        });
        if (!res.ok || !res.body) {
          throw new Error(`下载响应异常 (HTTP ${res.status})`);
        }
        if (res.url && !isAllowedDownloadUrl(res.url, this.repo)) {
          throw new Error('安全拦截：重定向目标不在官方 GitHub Releases 允许列表中');
        }
        const total = Number(res.headers.get('content-length')) || myState.totalBytes || 0;
        if (isCurrent()) myState.totalBytes = total;

        outStream = createWriteStream(tmpPath);
        let streamErr = null;
        outStream.on('error', (e) => { streamErr = e; });

        reader = res.body.getReader();
        const hasher = crypto.createHash('sha256');
        let received = 0;

        while (true) {
          if (streamErr) throw streamErr;
          if (!isCurrent()) throw new Error('下载已被新任务取代');
          const { value, done } = await reader.read();
          if (done) break;
          const chunkBuf = Buffer.from(value);
          received += chunkBuf.byteLength;
          hasher.update(chunkBuf);
          await writeChunkWithBackpressure(outStream, chunkBuf);
          if (isCurrent()) {
            myState.downloadedBytes = received;
            myState.progress = total > 0 ? Math.min(99, Math.round((received / total) * 100)) : 50;
          }
        }

        if (streamErr) throw streamErr;
        if (received <= 0) {
          throw new Error('下载内容为空，请重试');
        }

        await new Promise((resolve, reject) => {
          outStream.once('finish', resolve);
          outStream.once('error', reject);
          outStream.end();
        });
        outStream = null;

        const actualSha256 = hasher.digest('hex');
        if (actualSha256 !== trustedSha256) {
          throw new Error(
            `安全拦截：安装包 SHA-256 完整性校验不通过（期望 ${trustedSha256.slice(0, 12)}…，实际 ${actualSha256.slice(0, 12)}…）`
          );
        }

        await this._withFsLock(async () => {
          if (!isCurrent()) {
            await fs.unlink(tmpPath).catch(() => {});
            return;
          }
          await renameWithRetry(tmpPath, targetPath);
          if (isCurrent()) {
            myState.state = 'downloaded';
            myState.progress = 100;
            myState.downloadedBytes = received;
            myState.totalBytes = received;
            myState.sha256 = actualSha256;
            myState.verifiedSha256 = true;
          }
        });
      } catch (err) {
        if (reader) {
          try { await reader.cancel(); } catch { /* ignore */ }
        }
        if (outStream) {
          await destroyStreamAndWait(outStream);
        }
        await fs.unlink(tmpPath).catch(() => {});
        if (isCurrent()) {
          myState.state = 'error';
          myState.verifiedSha256 = false;
          myState.sha256 = null;
          myState.error = err.name === 'AbortError' ? '下载已取消' : `下载失败：${err.message}`;
        }
      } finally {
        if (reader) {
          try { reader.releaseLock(); } catch { /* ignore */ }
        }
        if (this.activeAbort === ctrl) this.activeAbort = null;
        if (this._activeDownloadToken === myToken) this._activeDownloadToken = null;
      }
    })();

    return { ok: true, download: { ...myState } };
  }

  async launchInstaller() {
    if (this.downloadState.state !== 'downloaded' || !this.downloadState.filePath) {
      throw new Error('尚未完成更新包下载，请先下载安装包');
    }
    if (!this.downloadState.verifiedSha256 || !this.downloadState.sha256) {
      throw new Error('安全拦截：安装包缺少官方可信 SHA-256 完整性验证凭证，已拒绝执行');
    }
    const target = path.resolve(this.downloadState.filePath);
    const dirBase = path.resolve(this.downloadDir);
    const dirPrefix = dirBase.endsWith(path.sep) ? dirBase : `${dirBase}${path.sep}`;
    const targetCmp = process.platform === 'win32' ? target.toLowerCase() : target;
    const prefixCmp = process.platform === 'win32' ? dirPrefix.toLowerCase() : dirPrefix;
    if (!targetCmp.startsWith(prefixCmp)) {
      throw new Error('拒绝启动非受管更新目录中的程序');
    }
    const stat = await fs.stat(target).catch(() => null);
    if (!stat || !stat.isFile()) {
      throw new Error('找不到已下载的安装包文件，请重新下载');
    }

    const diskSha256 = await computeFileSha256(target);
    if (diskSha256 !== this.downloadState.sha256) {
      throw new Error('安全拦截：磁盘上的安装包哈希自下载后发生变更，已拒绝执行');
    }

    await new Promise((resolve, reject) => {
      let settled = false;
      const child = spawn(target, [], {
        detached: true,
        stdio: 'ignore',
        windowsHide: false,
      });
      child.once('error', (err) => {
        if (settled) return;
        settled = true;
        reject(new Error(`无法启动安装程序：${err.message}`));
      });
      child.once('spawn', () => {
        if (settled) return;
        settled = true;
        child.unref();
        resolve();
      });
    });

    // If running inside Electron desktop app, gracefully quit after handoff so installer can replace files cleanly
    if (this.onRequestQuit) {
      setTimeout(() => {
        try { this.onRequestQuit(); } catch { /* ignore */ }
      }, 650).unref();
    }

    return {
      ok: true,
      launched: true,
      filePath: target,
      willQuitApp: Boolean(this.onRequestQuit),
    };
  }
}
