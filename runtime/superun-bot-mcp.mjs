/**
 * 托管 Bot 的 OAuth 2.1、Streamable HTTP MCP 和 OSS 附件客户端。
 * 会话通过调用方提供的私有目录持久化，并按专属 MCP URL 隔离。
 * 浏览器授权、令牌续期和附件请求沿用同一份资源标识，凭据只写入授权目录。
 */
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const MCP_PROTOCOL_VERSION = '2025-03-26';
const DEFAULT_SCOPE = 'email';
const LOCK_STALE_MS = 30_000;
const LOCK_TIMEOUT_MS = 15_000;
const OAUTH_FETCH_TIMEOUT_MS = 25_000;
const DEFAULT_AUTH_TIMEOUT_MS = 180_000;
const TOKEN_EXPIRY_SKEW_MS = 30_000;
const DEFAULT_MAX_DOWNLOAD_BYTES = 50 * 1024 * 1024;
const MAX_OSS_PARTS = 10_000;
const OSS_PREPARE_BATCH_SIZE = 32;
const OSS_ALLOWED_HOST_RE = /^(?:[a-z0-9-]+\.)?oss-[a-z0-9-]+\.aliyuncs\.com$/i;
const SAFE_HOSTNAME_RE = /^(?:\[[0-9a-f:]+\]|[a-z0-9.-]+)$/i;
const OSS_ALLOWED_HEADERS = new Set(['content-type', 'x-oss-forbid-overwrite']);
const ETAG_RE = /^(?:"[0-9a-f]{32}"|[0-9a-f]{32})$/i;
const ACTION_ID_RE = /^[0-9a-f]{64}$/;
const CONNECTOR_MODES = new Set(['get_url', 'complete', 'cancel']);

export class BotMcpError extends Error {
  constructor(code, message, details = undefined) {
    super(message);
    this.name = 'BotMcpError';
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}

function hasUnsafeControlOrWhitespace(value) {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x20 || code === 0x7f) return true;
  }
  return false;
}

export function validateMcpUrl(rawUrl, allowLoopbackHttp = false) {
  if (
    typeof rawUrl !== 'string' ||
    !/^https?:\/\//i.test(rawUrl) ||
    hasUnsafeControlOrWhitespace(rawUrl) ||
    /[\\?#@]/.test(rawUrl)
  ) {
    throw new BotMcpError('invalid_mcp_url', 'Invalid MCP URL');
  }
  if (rawUrl.includes('..')) {
    throw new BotMcpError('invalid_mcp_url', 'Invalid MCP URL path');
  }
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new BotMcpError('invalid_mcp_url', 'Unable to parse MCP URL');
  }
  const isLoopback = parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost';
  const validProtocol = parsed.protocol === 'https:' || (allowLoopbackHttp && isLoopback && parsed.protocol === 'http:');
  if (
    !validProtocol ||
    !parsed.hostname ||
    !SAFE_HOSTNAME_RE.test(parsed.hostname) ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash
  ) {
    throw new BotMcpError('invalid_mcp_url', 'MCP URL must be a clean HTTPS endpoint');
  }
  return parsed;
}

export function validateSameOriginEndpoint(endpoint, issuerUrl, label, allowLoopbackHttp = false) {
  if (typeof endpoint !== 'string' || !/^https?:\/\//i.test(endpoint) || hasUnsafeControlOrWhitespace(endpoint)) {
    throw new BotMcpError('invalid_oauth_metadata', `Invalid ${label} in OAuth metadata`);
  }
  let target;
  let issuer;
  try {
    target = new URL(endpoint);
    issuer = new URL(issuerUrl);
  } catch {
    throw new BotMcpError('invalid_oauth_metadata', `Malformed ${label} in OAuth metadata`);
  }
  const isLoopback = target.hostname === '127.0.0.1' || target.hostname === 'localhost';
  const validProtocol = target.protocol === 'https:' || (allowLoopbackHttp && isLoopback && target.protocol === 'http:');
  if (
    !validProtocol ||
    !SAFE_HOSTNAME_RE.test(target.hostname) ||
    target.origin !== issuer.origin ||
    target.username ||
    target.password
  ) {
    throw new BotMcpError('invalid_oauth_metadata', `${label} must use the same HTTPS origin as issuer`);
  }
  return target.toString();
}

export function validateOssSignedUrl(rawUrl, label, allowLoopbackHttp = false) {
  if (typeof rawUrl !== 'string' || !/^https?:\/\//i.test(rawUrl) || hasUnsafeControlOrWhitespace(rawUrl)) {
    throw new BotMcpError('invalid_oss_url', `Invalid OSS ${label} URL`);
  }
  const beforeQuery = rawUrl.split(/[?#]/, 1)[0];
  if (beforeQuery.includes('@')) {
    throw new BotMcpError('invalid_oss_url', `OSS ${label} URL must not include userinfo`);
  }
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new BotMcpError('invalid_oss_url', `Malformed OSS ${label} URL`);
  }
  const isLoopback = parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost';
  const allowedByLoopback = allowLoopbackHttp && isLoopback && parsed.protocol === 'http:';
  const allowedByOss =
    parsed.protocol === 'https:' && !parsed.port && OSS_ALLOWED_HOST_RE.test(parsed.hostname);
  if (
    (!allowedByOss && !allowedByLoopback) ||
    !SAFE_HOSTNAME_RE.test(parsed.hostname) ||
    parsed.username ||
    parsed.password
  ) {
    throw new BotMcpError('invalid_oss_url', `Rejected non-OSS ${label} URL`);
  }
  return rawUrl;
}

export function filterOssHeaders(rawHeaders) {
  const out = {};
  if (!rawHeaders || typeof rawHeaders !== 'object') return out;
  for (const [key, value] of Object.entries(rawHeaders)) {
    if (typeof key === 'string' && typeof value === 'string') {
      const lower = key.toLowerCase();
      if (OSS_ALLOWED_HEADERS.has(lower)) {
        out[lower] = value;
      }
    }
  }
  return out;
}

/**
 * 确保 Bot 的凭据目录存在且可读写。权限只作用于 Bot 会话目录，项目配置目录由 CLI 自行管理。
 * @param {string} sessionsDir 调用方提供的 Bot 会话目录。
 * @returns {string} 可存放 Bot 授权会话的目录。
 * @throws {BotMcpError} Bot 会话目录无法创建或访问时抛出。
 */
function ensureSessionDir(sessionsDir) {
  try {
    fs.mkdirSync(sessionsDir, { recursive: true, mode: 0o700 });
    try {
      fs.chmodSync(sessionsDir, 0o700);
    } catch {
      /* Windows 文件系统可能没有 POSIX chmod 语义。 */
    }
    fs.accessSync(sessionsDir, fs.constants.R_OK | fs.constants.W_OK);
  } catch {
    throw new BotMcpError('state_dir_unwritable', `Bot session directory is not writable: ${sessionsDir}`);
  }
  return sessionsDir;
}

export function sessionKeyForUrl(mcpUrl) {
  return crypto.createHash('sha256').update(mcpUrl).digest('hex').slice(0, 32);
}

function sessionPaths(sessionsDir, mcpUrl) {
  const key = sessionKeyForUrl(mcpUrl);
  return {
    file: path.join(sessionsDir, `${key}.json`),
    lock: path.join(sessionsDir, `${key}.lock`),
  };
}

export function readSessionFile(filePath) {
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    return null;
  }
}

export function writeSessionFileAtomic(filePath, data) {
  const dir = path.dirname(filePath);
  const tmpPath = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
  const payload = JSON.stringify(data, null, 2) + '\n';
  try {
    fs.writeFileSync(tmpPath, payload, { mode: 0o600, encoding: 'utf8' });
    try {
      fs.chmodSync(tmpPath, 0o600);
    } catch {
      /* ignore on platforms without POSIX chmod */
    }
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      /* ignore cleanup error */
    }
    throw err;
  }
}

function readLockToken(lockPath) {
  try {
    const parsed = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
    return typeof parsed?.token === 'string' ? parsed.token : null;
  } catch {
    return null;
  }
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

export async function withSessionLock(lockPath, fn, options = {}) {
  const staleMs = options.staleMs ?? LOCK_STALE_MS;
  const timeoutMs = options.timeoutMs ?? LOCK_TIMEOUT_MS;
  const deadline = Date.now() + timeoutMs;
  const lockToken = crypto.randomBytes(16).toString('hex');
  let delayMs = 25;
  let acquired = false;

  while (!acquired) {
    try {
      const fd = fs.openSync(lockPath, 'wx', 0o600);
      try {
        fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, token: lockToken, createdAt: Date.now() }), 'utf8');
      } finally {
        fs.closeSync(fd);
      }
      acquired = true;
    } catch (err) {
      if (!err || err.code !== 'EEXIST') {
        throw new BotMcpError('lock_failed', 'Unable to acquire session lock');
      }
      let stale = false;
      let staleIno;
      let staleMtimeMs;
      let staleToken;
      try {
        const stat = fs.statSync(lockPath);
        if (Date.now() - stat.mtimeMs > staleMs) {
          stale = true;
          staleIno = stat.ino;
          staleMtimeMs = stat.mtimeMs;
          staleToken = readLockToken(lockPath);
        }
      } catch (statErr) {
        if (statErr && statErr.code === 'ENOENT') continue;
      }
      if (stale) {
        try {
          // 再次确认锁文件仍是刚才看到的陈旧实例，避免两个等待方互相删掉刚抢到的新锁。
          const currentStat = fs.statSync(lockPath);
          const currentToken = readLockToken(lockPath);
          if (
            currentStat.ino === staleIno &&
            currentStat.mtimeMs === staleMtimeMs &&
            currentToken === staleToken
          ) {
            fs.unlinkSync(lockPath);
          }
        } catch {
          /* another process may have removed or replaced it */
        }
        continue;
      }
      if (Date.now() >= deadline) {
        throw new BotMcpError('lock_timeout', 'Timed out waiting for concurrent session refresh lock');
      }
      await sleep(delayMs);
      delayMs = Math.min(delayMs * 2, 250);
    }
  }

  try {
    return await fn();
  } finally {
    try {
      if (readLockToken(lockPath) === lockToken) {
        fs.unlinkSync(lockPath);
      }
    } catch {
      /* ignore */
    }
  }
}

export function parseWwwAuthenticate(headerValue) {
  const result = {};
  if (typeof headerValue !== 'string') return result;
  const regex = /([a-zA-Z0-9_-]+)="([^"]*)"/g;
  let match = regex.exec(headerValue);
  while (match) {
    result[match[1]] = match[2];
    match = regex.exec(headerValue);
  }
  return result;
}

export function parseSseJsonRpc(bodyText) {
  const frames = bodyText.split(/\r?\n\r?\n/);
  let lastParsed = null;
  for (const frame of frames) {
    const dataLines = frame
      .split(/\r?\n/)
      .filter(line => line.startsWith('data:'))
      .map(line => line.slice(5).trimStart());
    if (!dataLines.length) continue;
    const joined = dataLines.join('\n').trim();
    if (!joined || joined === '[DONE]') continue;
    try {
      lastParsed = JSON.parse(joined);
    } catch {
      throw new BotMcpError('invalid_mcp_response', 'Invalid JSON-RPC payload in SSE response');
    }
  }
  if (!lastParsed) {
    throw new BotMcpError('invalid_mcp_response', 'Empty SSE response from MCP server');
  }
  return lastParsed;
}

export async function discoverOAuthConfig(mcpUrl, options = {}) {
  const fetchImpl = options.fetchImpl ?? fetch;
  const allowLoopbackHttp = Boolean(options.allowLoopbackHttp);
  const parsedMcp = validateMcpUrl(mcpUrl, allowLoopbackHttp);
  let metadataUrl = `${parsedMcp.origin}/.well-known/oauth-protected-resource${parsedMcp.pathname}`;
  let wwwAuthScope;

  let prRes = await fetchImpl(metadataUrl, {
    method: 'GET',
    headers: { Accept: 'application/json' },
    redirect: 'error',
  });

  if (prRes.status !== 200) {
    const probe = await fetchImpl(mcpUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping', params: {} }),
      redirect: 'error',
    });
    if (probe.status === 401) {
      const challenge = parseWwwAuthenticate(probe.headers.get('www-authenticate'));
      if (challenge.scope) wwwAuthScope = challenge.scope.trim();
      if (challenge.resource_metadata) {
        metadataUrl = validateSameOriginEndpoint(
          challenge.resource_metadata,
          parsedMcp.origin,
          'resource_metadata',
          allowLoopbackHttp
        );
        prRes = await fetchImpl(metadataUrl, {
          method: 'GET',
          headers: { Accept: 'application/json' },
          redirect: 'error',
        });
      }
    }
  }

  if (prRes.status !== 200) {
    throw new BotMcpError('oauth_discovery_failed', `Protected resource metadata unavailable (HTTP ${prRes.status})`);
  }

  const prMeta = await prRes.json();
  const resource = typeof prMeta?.resource === 'string' ? prMeta.resource : '';
  const authServers = Array.isArray(prMeta?.authorization_servers) ? prMeta.authorization_servers : [];
  const issuer = typeof authServers[0] === 'string' ? authServers[0].replace(/\/+$/, '') : '';
  if (resource !== mcpUrl) {
    throw new BotMcpError('invalid_oauth_metadata', 'OAuth protected resource does not match MCP URL');
  }
  if (!issuer) {
    throw new BotMcpError('invalid_oauth_metadata', 'Missing authorization_servers in protected resource metadata');
  }
  const parsedIssuer = validateMcpUrl(issuer, allowLoopbackHttp);
  const scopesSupported = Array.isArray(prMeta?.scopes_supported)
    ? prMeta.scopes_supported.filter(item => typeof item === 'string' && item.trim())
    : [];
  const scope = scopesSupported[0]?.trim() || wwwAuthScope || DEFAULT_SCOPE;

  const issuerPath = parsedIssuer.pathname.replace(/\/+$/, '');
  const asCandidates = issuerPath
    ? [
        `${parsedIssuer.origin}/.well-known/oauth-authorization-server${issuerPath}`,
        `${issuer}/.well-known/oauth-authorization-server`,
      ]
    : [`${parsedIssuer.origin}/.well-known/oauth-authorization-server`];

  let asMeta = null;
  for (const candidate of asCandidates) {
    const res = await fetchImpl(candidate, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      redirect: 'error',
    });
    if (res.status === 200) {
      asMeta = await res.json();
      break;
    }
  }
  if (!asMeta || typeof asMeta !== 'object') {
    throw new BotMcpError('oauth_discovery_failed', 'Authorization server metadata unavailable');
  }

  const authorizationEndpoint = validateSameOriginEndpoint(
    asMeta.authorization_endpoint,
    issuer,
    'authorization_endpoint',
    allowLoopbackHttp
  );
  const tokenEndpoint = validateSameOriginEndpoint(asMeta.token_endpoint, issuer, 'token_endpoint', allowLoopbackHttp);
  const registrationEndpoint = asMeta.registration_endpoint
    ? validateSameOriginEndpoint(asMeta.registration_endpoint, issuer, 'registration_endpoint', allowLoopbackHttp)
    : undefined;

  return {
    resource,
    issuer,
    scope,
    authorizationEndpoint,
    tokenEndpoint,
    registrationEndpoint,
  };
}

function base64Url(buffer) {
  return buffer.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function parseLoopbackPort(redirectUri) {
  if (typeof redirectUri !== 'string') return 0;
  try {
    const parsed = new URL(redirectUri);
    if (parsed.protocol === 'http:' && parsed.hostname === '127.0.0.1' && parsed.pathname === '/callback') {
      const port = Number(parsed.port);
      if (Number.isInteger(port) && port > 0 && port < 65536) return port;
    }
  } catch {
    return 0;
  }
  return 0;
}

export function launchBrowserNoShell(url, platform = process.platform, execFileImpl = execFile) {
  if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) return;
  let command;
  let args;
  if (platform === 'darwin') {
    command = 'open';
    args = [url];
  } else if (platform === 'win32') {
    command = 'rundll32';
    args = ['url.dll,FileProtocolHandler', url];
  } else {
    command = 'xdg-open';
    args = [url];
  }
  try {
    const child = execFileImpl(command, args, { windowsHide: true }, () => {
      /* ignore launch failure; stderr always prints the URL */
    });
    if (child && typeof child.unref === 'function') child.unref();
  } catch {
    /* ignore launch failure; stderr always prints the URL */
  }
}

async function registerDynamicClient(discovery, redirectUri, fetchImpl) {
  if (!discovery.registrationEndpoint) {
    throw new BotMcpError('dcr_unavailable', 'Authorization server does not expose dynamic client registration');
  }
  const res = await fetchImpl(discovery.registrationEndpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({
      client_name: 'superun-bot-skill-client',
      redirect_uris: [redirectUri],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    }),
    redirect: 'error',
  });
  if (res.status < 200 || res.status >= 300) {
    throw new BotMcpError('dcr_failed', `Dynamic client registration failed (HTTP ${res.status})`);
  }
  const data = await res.json();
  if (typeof data?.client_id !== 'string' || !data.client_id) {
    throw new BotMcpError('dcr_failed', 'Dynamic client registration did not return client_id');
  }
  return data.client_id;
}

function listenLoopbackServer(preferredPort) {
  return new Promise((resolve, reject) => {
    const server = http.createServer();
    const onError = err => {
      server.removeAllListeners();
      reject(err);
    };
    server.once('error', onError);
    server.listen(preferredPort, '127.0.0.1', () => {
      server.off('error', onError);
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        server.close();
        reject(new Error('Invalid loopback address'));
        return;
      }
      resolve({ server, port: addr.port });
    });
  });
}

function closeHttpServer(server) {
  return new Promise(resolve => {
    server.close(() => resolve());
    if (typeof server.closeIdleConnections === 'function') server.closeIdleConnections();
  });
}

async function openCallbackServer(preferredPort) {
  if (preferredPort > 0) {
    try {
      return { ...(await listenLoopbackServer(preferredPort)), reusedPort: true };
    } catch (err) {
      if (!err || err.code !== 'EADDRINUSE') throw err;
    }
  }
  return { ...(await listenLoopbackServer(0)), reusedPort: false };
}

function isSessionCompatible(session, discovery, mcpUrl) {
  return Boolean(
    session &&
      session.mcpUrl === mcpUrl &&
      session.issuer === discovery.issuer &&
      session.resource === discovery.resource &&
      session.scope === discovery.scope
  );
}

function isTokenFresh(session) {
  return Boolean(
    session &&
      typeof session.access_token === 'string' &&
      session.access_token &&
      typeof session.expires_at === 'number' &&
      session.expires_at - Date.now() > TOKEN_EXPIRY_SKEW_MS
  );
}

export async function refreshAccessToken(mcpUrl, discovery, options = {}) {
  const fetchImpl = options.fetchImpl ?? fetch;
  const sessionsDir = ensureSessionDir(options.sessionsDir);
  const paths = sessionPaths(sessionsDir, mcpUrl);
  const previousAccessToken = options.failedAccessToken;

  return withSessionLock(paths.lock, async () => {
    const latest = readSessionFile(paths.file);
    if (!isSessionCompatible(latest, discovery, mcpUrl)) {
      return null;
    }
    if (isTokenFresh(latest) && (!previousAccessToken || latest.access_token !== previousAccessToken)) {
      return latest;
    }
    if (typeof latest.refresh_token !== 'string' || !latest.refresh_token || !latest.client_id) {
      return null;
    }

    const body = new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: latest.refresh_token,
      client_id: latest.client_id,
      resource: discovery.resource,
    });
    const timeoutController = new AbortController();
    const timeoutId = setTimeout(() => timeoutController.abort(), options.oauthFetchTimeoutMs ?? OAUTH_FETCH_TIMEOUT_MS);
    if (typeof timeoutId.unref === 'function') timeoutId.unref();
    let res;
    try {
      res = await fetchImpl(discovery.tokenEndpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
        body: body.toString(),
        redirect: 'error',
        signal: timeoutController.signal,
      });
    } finally {
      clearTimeout(timeoutId);
    }
    if (res.status < 200 || res.status >= 300) {
      let errCode = '';
      try {
        const errJson = await res.json();
        if (typeof errJson?.error === 'string') errCode = errJson.error;
      } catch {
        /* ignore non-JSON error body; never leak raw body */
      }
      if (errCode === 'invalid_client') {
        writeSessionFileAtomic(paths.file, {
          mcpUrl, issuer: discovery.issuer, resource: discovery.resource, scope: discovery.scope,
          login_mode: latest.login_mode,
        });
      }
      return null;
    }
    const tokenJson = await res.json();
    if (typeof tokenJson?.access_token !== 'string' || !tokenJson.access_token) {
      return null;
    }
    const expiresInSec = Number(tokenJson.expires_in);
    const updated = {
      ...latest,
      access_token: tokenJson.access_token,
      refresh_token: typeof tokenJson.refresh_token === 'string' && tokenJson.refresh_token ? tokenJson.refresh_token : latest.refresh_token,
      expires_at: Date.now() + (Number.isFinite(expiresInSec) && expiresInSec > 0 ? expiresInSec * 1000 : 3600_000),
      updated_at: Date.now(),
    };
    writeSessionFileAtomic(paths.file, updated);
    return updated;
  });
}

/**
 * 通过目标项目的公网中转领取授权码。换票仍直连 MCP 发现的授权服务器，
 * 使云端登录与本地登录有相同的 Bot 资源约束，且中转不接触令牌和 PKCE verifier。
 * @param {string} mcpUrl 已核对的 Bot MCP 地址。
 * @param {object} discovery MCP 发现的授权地址、资源和 scope。
 * @param {object} options 私有会话目录及本次授权运行选项。
 * @returns {Promise<object>} 可写入本地目录的 Bot 授权会话。
 * @throws {BotMcpError} 中转不可用、回执不匹配或用户未完成授权时抛出。
 */
async function runManagedLogin(mcpUrl, discovery, options) {
  const fetchImpl = options.fetchImpl ?? fetch;
  const paths = sessionPaths(ensureSessionDir(options.sessionsDir), mcpUrl);
  const previousAccessToken = readSessionFile(paths.file)?.access_token;
  const project = new URL(discovery.issuer);
  const relay = new URL('/functions/v1/superun-oauth', project).href;
  const callback = relay + '/callback';
  const verifier = base64Url(crypto.randomBytes(32));
  const challenge = base64Url(crypto.createHash('sha256').update(verifier).digest());
  const headers = { 'Content-Type': 'application/json', Accept: 'application/json' };
  const relayRequest = async (route, body, timeoutMs = OAUTH_FETCH_TIMEOUT_MS) => {
    const response = await fetchImpl(relay + route, {
      method: 'POST', headers, redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
      body: JSON.stringify(body),
    });
    return { response, data: await response.json().catch(() => null) };
  };
  const { response, data } = await relayRequest('/requests', {
    code_challenge: challenge, code_challenge_method: 'S256', resource: discovery.resource,
  });
  if (!response.ok) {
    throw new BotMcpError('managed_oauth_unavailable', `Bot managed authorization is unavailable (HTTP ${response.status})`);
  }
  let authorize;
  try {
    authorize = new URL(data?.authorization_url);
  } catch {
    throw new BotMcpError('invalid_managed_authorization', 'Managed authorization returned an invalid URL');
  }
  if (!/^[a-f0-9]{64}$/.test(data.request_id ?? '') || !/^[a-f0-9]{64}$/.test(data.poll_token ?? '') ||
      typeof data.client_id !== 'string' || !data.client_id || data.redirect_uri !== callback ||
      authorize.origin !== new URL(discovery.authorizationEndpoint).origin ||
      authorize.pathname !== new URL(discovery.authorizationEndpoint).pathname ||
      authorize.username || authorize.password || authorize.hash ||
      !Object.entries({
        state: data.request_id, client_id: data.client_id, redirect_uri: callback,
        response_type: 'code', code_challenge: challenge, code_challenge_method: 'S256',
        scope: discovery.scope, resource: discovery.resource,
      }).every(([key, expected]) => {
        const values = authorize.searchParams.getAll(key);
        return values.length === 1 && values[0] === expected;
      }) ||
      !Number.isInteger(data.expires_in) || data.expires_in < 1 || data.expires_in > 600 ||
      !Number.isInteger(data.interval) || data.interval < 1 || data.interval > 30) {
    throw new BotMcpError('invalid_managed_authorization', 'Managed authorization does not match this Bot or PKCE request');
  }
  const deadline = Date.now() + Math.min(data.expires_in * 1000, options.authTimeoutMs ?? data.expires_in * 1000);
  const logStderr = options.logStderr ?? (message => process.stderr.write(message + '\n'));
  logStderr(`Open this URL in your browser to authorize superun Bot access:\n${authorize.href}`);
  while (Date.now() < deadline) {
    await delay(Math.min(data.interval * 1000, deadline - Date.now()));
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    const poll = await relayRequest('/poll', {
      request_id: data.request_id, poll_token: data.poll_token,
    }, Math.min(remaining, OAUTH_FETCH_TIMEOUT_MS));
    if (poll.response.status === 202 && poll.data?.status === 'pending') continue;
    if (poll.data?.error === 'access_denied') {
      throw new BotMcpError('oauth_authorization_denied', 'Authorization was declined');
    }
    if (poll.data?.error === 'expired_request') break;
    if (!poll.response.ok || poll.data?.status !== 'authorized' || typeof poll.data.code !== 'string' || !poll.data.code) {
      throw new BotMcpError('managed_oauth_poll_failed', 'Could not receive the authorization code');
    }
    const exchanged = await fetchImpl(discovery.tokenEndpoint, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(OAUTH_FETCH_TIMEOUT_MS),
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: new URLSearchParams({
        grant_type: 'authorization_code', code: poll.data.code, redirect_uri: callback,
        client_id: data.client_id, code_verifier: verifier, resource: discovery.resource,
      }),
    });
    const tokens = await exchanged.json().catch(() => null);
    if (!exchanged.ok || typeof tokens?.access_token !== 'string' || !tokens.access_token ||
        typeof tokens.refresh_token !== 'string' || !tokens.refresh_token) {
      throw new BotMcpError('oauth_token_exchange_failed', `Managed token exchange failed (HTTP ${exchanged.status})`);
    }
    const expiresSeconds = Number(tokens.expires_in);
    const session = {
      mcpUrl, issuer: discovery.issuer, resource: discovery.resource, scope: discovery.scope,
      login_mode: 'managed', client_id: data.client_id, registered_redirect_uri: callback,
      access_token: tokens.access_token, refresh_token: tokens.refresh_token,
      expires_at: Date.now() + (Number.isFinite(expiresSeconds) && expiresSeconds > 0 ? expiresSeconds * 1000 : 3600_000),
      updated_at: Date.now(),
    };
    await withSessionLock(paths.lock, async () => {
      if (readSessionFile(paths.file)?.access_token !== previousAccessToken) {
        throw new BotMcpError('oauth_session_changed', 'Bot authorization changed while waiting for this login');
      }
      writeSessionFileAtomic(paths.file, session);
    });
    return session;
  }
  throw new BotMcpError('oauth_timeout', 'Authorization timed out waiting for the public callback');
}

export async function runInteractiveLogin(mcpUrl, discovery, options = {}) {
  if (options.loginMode === 'managed') return runManagedLogin(mcpUrl, discovery, options);
  const fetchImpl = options.fetchImpl ?? fetch;
  const sessionsDir = ensureSessionDir(options.sessionsDir);
  const paths = sessionPaths(sessionsDir, mcpUrl);
  const timeoutMs = options.authTimeoutMs ?? DEFAULT_AUTH_TIMEOUT_MS;
  const openUrl = options.openUrl ?? (url => launchBrowserNoShell(url));
  const logStderr = options.logStderr ?? (msg => process.stderr.write(msg + '\n'));

  const attemptLogin = async forceFreshDcr => {
    const existing = readSessionFile(paths.file);
    const canReuseClient =
      !forceFreshDcr &&
      existing &&
      existing.issuer === discovery.issuer &&
      typeof existing.client_id === 'string' &&
      existing.client_id &&
      typeof existing.registered_redirect_uri === 'string';
    const preferredPort = canReuseClient ? parseLoopbackPort(existing.registered_redirect_uri) : 0;

    const { server, port, reusedPort } = await openCallbackServer(preferredPort);
    const redirectUri = `http://127.0.0.1:${port}/callback`;

    try {
      let clientId;
      if (canReuseClient && reusedPort && existing.registered_redirect_uri === redirectUri) {
        clientId = existing.client_id;
      } else {
        clientId = await registerDynamicClient(discovery, redirectUri, fetchImpl);
      }

      const codeVerifier = base64Url(crypto.randomBytes(32));
      const codeChallenge = base64Url(crypto.createHash('sha256').update(codeVerifier).digest());
      const state = base64Url(crypto.randomBytes(24));

      const authUrl = new URL(discovery.authorizationEndpoint);
      authUrl.searchParams.set('response_type', 'code');
      authUrl.searchParams.set('client_id', clientId);
      authUrl.searchParams.set('redirect_uri', redirectUri);
      authUrl.searchParams.set('code_challenge', codeChallenge);
      authUrl.searchParams.set('code_challenge_method', 'S256');
      authUrl.searchParams.set('state', state);
      authUrl.searchParams.set('scope', discovery.scope);
      authUrl.searchParams.set('resource', discovery.resource);

      const callbackResult = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new BotMcpError('oauth_timeout', 'Authorization timed out waiting for browser callback'));
        }, timeoutMs);

        server.on('request', (req, res) => {
          let reqUrl;
          try {
            reqUrl = new URL(req.url || '/', `http://127.0.0.1:${port}`);
          } catch {
            res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
            res.end('Bad request');
            return;
          }
          if (reqUrl.pathname !== '/callback') {
            res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
            res.end('Not found');
            return;
          }
          const returnedState = reqUrl.searchParams.get('state');
          const oauthError = reqUrl.searchParams.get('error');
          const code = reqUrl.searchParams.get('code');

          if (returnedState !== state) {
            res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8', Connection: 'close' });
            res.end('<html><body><h3>Authorization failed</h3><p>Invalid state parameter.</p></body></html>');
            clearTimeout(timer);
            reject(new BotMcpError('oauth_state_mismatch', 'OAuth callback state mismatch'));
            return;
          }
          if (oauthError) {
            res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8', Connection: 'close' });
            res.end('<html><body><h3>Authorization cancelled or rejected</h3><p>You can close this tab.</p></body></html>');
            clearTimeout(timer);
            resolve({ error: oauthError });
            return;
          }
          if (!code) {
            res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8', Connection: 'close' });
            res.end('<html><body><h3>Authorization failed</h3><p>Missing authorization code.</p></body></html>');
            clearTimeout(timer);
            reject(new BotMcpError('oauth_missing_code', 'OAuth callback did not include authorization code'));
            return;
          }

          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', Connection: 'close' });
          res.end('<html><body><h3>Authorization completed</h3><p>You can close this tab and return to your AI tool.</p></body></html>');
          clearTimeout(timer);
          resolve({ code });
        });

        const authorizeUrlStr = authUrl.toString();
        logStderr(`Open this URL in your browser to authorize superun Bot access:\n${authorizeUrlStr}`);
        openUrl(authorizeUrlStr);
      });

      if (callbackResult.error) {
        if (!forceFreshDcr && (callbackResult.error === 'invalid_redirect_uri' || callbackResult.error === 'invalid_client')) {
          return { retryWithFreshDcr: true };
        }
        throw new BotMcpError('oauth_authorization_denied', `Authorization failed: ${callbackResult.error}`);
      }

      const tokenBody = new URLSearchParams({
        grant_type: 'authorization_code',
        code: callbackResult.code,
        redirect_uri: redirectUri,
        client_id: clientId,
        code_verifier: codeVerifier,
        resource: discovery.resource,
      });
      const tokenRes = await fetchImpl(discovery.tokenEndpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
        body: tokenBody.toString(),
        redirect: 'error',
      });
      if (tokenRes.status < 200 || tokenRes.status >= 300) {
        let tokenErrCode = '';
        try {
          const errJson = await tokenRes.json();
          if (typeof errJson?.error === 'string') tokenErrCode = errJson.error;
        } catch {
          /* never expose raw OAuth error response body */
        }
        if (!forceFreshDcr && (tokenErrCode === 'invalid_redirect_uri' || tokenErrCode === 'invalid_client')) {
          return { retryWithFreshDcr: true };
        }
        throw new BotMcpError('oauth_token_exchange_failed', `Token exchange failed (HTTP ${tokenRes.status})`);
      }

      const tokenJson = await tokenRes.json();
      if (typeof tokenJson?.access_token !== 'string' || !tokenJson.access_token) {
        throw new BotMcpError('oauth_token_exchange_failed', 'Token response missing access_token');
      }
      const expiresInSec = Number(tokenJson.expires_in);
      const saved = {
        mcpUrl,
        issuer: discovery.issuer,
        resource: discovery.resource,
        scope: discovery.scope,
        client_id: clientId,
        registered_redirect_uri: redirectUri,
        access_token: tokenJson.access_token,
        refresh_token: typeof tokenJson.refresh_token === 'string' ? tokenJson.refresh_token : undefined,
        expires_at: Date.now() + (Number.isFinite(expiresInSec) && expiresInSec > 0 ? expiresInSec * 1000 : 3600_000),
        updated_at: Date.now(),
      };
      await withSessionLock(paths.lock, async () => {
        writeSessionFileAtomic(paths.file, saved);
      });
      return { session: saved };
    } finally {
      await closeHttpServer(server);
    }
  };

  const first = await attemptLogin(false);
  if (first.retryWithFreshDcr) {
    const second = await attemptLogin(true);
    if (!second.session) {
      throw new BotMcpError('oauth_login_failed', 'Authorization failed after dynamic client re-registration');
    }
    return second.session;
  }
  return first.session;
}

export async function ensureAccessToken(mcpUrl, options = {}) {
  const discovery = options.discovery ?? (await discoverOAuthConfig(mcpUrl, options));
  const sessionsDir = ensureSessionDir(options.sessionsDir);
  const paths = sessionPaths(sessionsDir, mcpUrl);
  const existing = readSessionFile(paths.file);

  if (isSessionCompatible(existing, discovery, mcpUrl)) {
    if (isTokenFresh(existing)) {
      return { session: existing, discovery };
    }
    const refreshed = await refreshAccessToken(mcpUrl, discovery, { ...options, sessionsDir });
    if (refreshed) {
      return { session: refreshed, discovery };
    }
  } else if (existing && existing.issuer && existing.issuer !== discovery.issuer) {
    await withSessionLock(paths.lock, async () => {
      try {
        fs.unlinkSync(paths.file);
      } catch {
        /* ignore */
      }
    });
  }

  if (options.interactive === false) {
    throw new BotMcpError('authentication_required', 'Authentication required. Run login to authorize.');
  }
  const loginMode = options.loginMode ?? (isSessionCompatible(existing, discovery, mcpUrl) ? existing.login_mode : undefined);
  const session = await runInteractiveLogin(mcpUrl, discovery, { ...options, sessionsDir, loginMode });
  return { session, discovery };
}

async function postJsonRpc(mcpUrl, accessToken, payload, fetchImpl) {
  const res = await fetchImpl(mcpUrl, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'MCP-Protocol-Version': MCP_PROTOCOL_VERSION,
    },
    body: JSON.stringify(payload),
    redirect: 'error',
  });

  if (res.status === 401) {
    return { unauthorized: true, wwwAuthenticate: res.headers.get('www-authenticate') };
  }
  if (res.status === 404) {
    throw new BotMcpError('bot_not_found', 'This Bot is archived, disabled, or not ready for external MCP access.');
  }
  if (res.status === 413) {
    throw new BotMcpError('payload_too_large', 'Request payload exceeds the 512 KiB limit. Use file upload for large content.');
  }
  if (res.status === 502) {
    let code = 'upstream_error';
    try {
      const errBody = await res.json();
      if (typeof errBody?.error === 'string') code = errBody.error;
    } catch {
      /* ignore */
    }
    throw new BotMcpError(
      code,
      'The Bot service encountered an upstream credential or configuration error. Please contact the Bot owner (do not paste a PAT).'
    );
  }
  if (res.status === 503) {
    throw new BotMcpError('service_unavailable', 'The Bot service is temporarily unavailable. Please retry shortly.');
  }
  if (res.status === 202) {
    return { accepted: true };
  }
  if (res.status < 200 || res.status >= 300) {
    throw new BotMcpError('mcp_http_error', `MCP endpoint returned HTTP ${res.status}`);
  }

  const contentType = (res.headers.get('content-type') || '').toLowerCase();
  const bodyText = await res.text();
  const rpc = contentType.includes('text/event-stream') ? parseSseJsonRpc(bodyText) : JSON.parse(bodyText);
  if (rpc?.error) {
    throw new BotMcpError('jsonrpc_error', rpc.error.message || 'MCP JSON-RPC error', { code: rpc.error.code });
  }
  return { result: rpc?.result };
}

export async function callMcpMethod(mcpUrl, method, params = {}, options = {}) {
  const fetchImpl = options.fetchImpl ?? fetch;
  const { session, discovery } = await ensureAccessToken(mcpUrl, options);
  const payload = { jsonrpc: '2.0', id: 1, method, params };

  let response = await postJsonRpc(mcpUrl, session.access_token, payload, fetchImpl);
  if (response.unauthorized) {
    // Allow at most ONE silent refresh retry on 401 to prevent infinite refresh loops.
    const refreshed = await refreshAccessToken(mcpUrl, discovery, {
      ...options,
      failedAccessToken: session.access_token,
    });
    if (refreshed) {
      response = await postJsonRpc(mcpUrl, refreshed.access_token, payload, fetchImpl);
    }
    if (response.unauthorized) {
      if (options.interactive !== false && !refreshed) {
        const relogged = await runInteractiveLogin(mcpUrl, discovery, {
          ...options, loginMode: options.loginMode ?? session.login_mode,
        });
        response = await postJsonRpc(mcpUrl, relogged.access_token, payload, fetchImpl);
      }
      if (response.unauthorized) {
        throw new BotMcpError('unauthorized', 'Session rejected after refresh (HTTP 401). Please re-login.');
      }
    }
  }
  return response.accepted ? { accepted: true } : response.result;
}

export async function callMcpTool(mcpUrl, toolName, toolArgs = {}, options = {}) {
  const result = await callMcpMethod(mcpUrl, 'tools/call', { name: toolName, arguments: toolArgs }, options);
  if (result?.isError) {
    const structured = result.structuredContent;
    const code = typeof structured?.code === 'string' ? structured.code : 'mcp_tool_error';
    if (code === 'forbidden') {
      throw new BotMcpError(
        'forbidden',
        'Access denied: your account is not authorized to use this Bot. Please ask the Bot administrator to add your phone number in Access Permissions.',
        structured?.details
      );
    }
    if (code === 'anonymous_not_allowed') {
      throw new BotMcpError(
        'anonymous_not_allowed',
        'This Bot requires a verified phone account. Run login again and switch to a verified phone account in your browser.',
        structured?.details
      );
    }
    const textMsg =
      typeof structured?.error === 'string'
        ? structured.error
        : result.content?.[0]?.text || `Tool ${toolName} returned an error`;
    throw new BotMcpError(code, textMsg, structured?.details);
  }
  if (result?.structuredContent !== undefined) return result.structuredContent;
  const text = result?.content?.[0]?.text;
  if (typeof text === 'string') {
    try {
      return JSON.parse(text);
    } catch {
      return { text };
    }
  }
  return result;
}

function xmlEscape(value) {
  return String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function buildCompleteMultipartXml(etags) {
  const partsXml = etags
    .map(item => `<Part><PartNumber>${item.partNumber}</PartNumber><ETag>${xmlEscape(item.etag)}</ETag></Part>`)
    .join('');
  return `<CompleteMultipartUpload>${partsXml}</CompleteMultipartUpload>`;
}

async function bestEffortAbortUpload(abortTarget, fetchImpl, allowLoopbackHttp) {
  if (!abortTarget?.url) return;
  try {
    const abortUrl = validateOssSignedUrl(abortTarget.url, 'upload abort', allowLoopbackHttp);
    await fetchImpl(abortUrl, {
      method: 'DELETE',
      headers: filterOssHeaders(abortTarget.headers),
      redirect: 'error',
    });
  } catch {
    /* best effort cleanup */
  }
}

export async function uploadLocalFile(mcpUrl, filePath, options = {}) {
  const fetchImpl = options.fetchImpl ?? fetch;
  const allowLoopbackHttp = Boolean(options.allowLoopbackHttp);
  const resolved = path.resolve(filePath);
  const stat = fs.statSync(resolved);
  if (!stat.isFile() || stat.size <= 0) {
    throw new BotMcpError('invalid_file', 'Upload requires an existing non-empty file');
  }
  const filename = path.basename(resolved);
  const mimeType = options.mimeType || 'application/octet-stream';

  const initArgs = {
    filename,
    mime_type: mimeType,
    size_bytes: stat.size,
  };
  if (options.conversationId) initArgs.conversation_id = options.conversationId;

  const firstBatch = await callMcpTool(mcpUrl, 'bot_file_upload_prepare', initArgs, options);
  const conversationId = firstBatch?.conversation_id;
  const uploadToken = firstBatch?.upload_token;
  const partSize = Number(firstBatch?.part_size) || stat.size;
  if (!conversationId || !uploadToken || !Number.isInteger(partSize) || partSize <= 0) {
    throw new BotMcpError('invalid_upload_prepare', 'Invalid upload preparation response');
  }

  const totalParts = Math.ceil(stat.size / partSize);
  if (totalParts < 1 || totalParts > MAX_OSS_PARTS) {
    throw new BotMcpError('invalid_part_count', `File requires ${totalParts} parts (allowed range 1..${MAX_OSS_PARTS})`);
  }

  let latestComplete = firstBatch.complete;
  let latestAbort = firstBatch.abort;
  const signedPartMap = new Map();
  for (const part of firstBatch.parts || []) {
    signedPartMap.set(Number(part.part_number), part);
  }

  const uploadedEtags = [];
  const fd = fs.openSync(resolved, 'r');
  try {
    for (let partNumber = 1; partNumber <= totalParts; partNumber += 1) {
      if (!signedPartMap.has(partNumber)) {
        const batchNums = [];
        for (let n = partNumber; n <= Math.min(totalParts, partNumber + OSS_PREPARE_BATCH_SIZE - 1); n += 1) {
          batchNums.push(n);
        }
        const nextBatch = await callMcpTool(
          mcpUrl,
          'bot_file_upload_prepare',
          { conversation_id: conversationId, upload_token: uploadToken, part_numbers: batchNums },
          options
        );
        if (nextBatch?.complete) latestComplete = nextBatch.complete;
        if (nextBatch?.abort) latestAbort = nextBatch.abort;
        for (const part of nextBatch?.parts || []) {
          signedPartMap.set(Number(part.part_number), part);
        }
      }

      const partTarget = signedPartMap.get(partNumber);
      if (!partTarget?.url) {
        throw new BotMcpError('missing_upload_part', `Missing signed upload URL for part ${partNumber}`);
      }
      const partUrl = validateOssSignedUrl(partTarget.url, 'upload part', allowLoopbackHttp);
      const offset = (partNumber - 1) * partSize;
      const chunkLen = Math.min(partSize, stat.size - offset);
      const buffer = Buffer.alloc(chunkLen);
      let totalRead = 0;
      while (totalRead < chunkLen) {
        const bytesRead = fs.readSync(fd, buffer, totalRead, chunkLen - totalRead, offset + totalRead);
        if (bytesRead === 0) break;
        totalRead += bytesRead;
      }
      if (totalRead !== chunkLen) {
        throw new BotMcpError('invalid_file', 'File size changed during upload');
      }

      const putRes = await fetchImpl(partUrl, {
        method: 'PUT',
        headers: filterOssHeaders(partTarget.headers),
        body: buffer,
        redirect: 'error',
      });
      if (putRes.status < 200 || putRes.status >= 300) {
        throw new BotMcpError('oss_part_upload_failed', `OSS part ${partNumber} upload failed (HTTP ${putRes.status})`);
      }
      const etag = (putRes.headers.get('etag') || '').trim();
      if (!ETAG_RE.test(etag)) {
        throw new BotMcpError('invalid_oss_etag', `OSS part ${partNumber} returned invalid ETag`);
      }
      uploadedEtags.push({ partNumber, etag });
    }
  } catch (err) {
    await bestEffortAbortUpload(latestAbort, fetchImpl, allowLoopbackHttp);
    throw err;
  } finally {
    fs.closeSync(fd);
  }

  const completeUrl = validateOssSignedUrl(latestComplete?.url, 'upload complete', allowLoopbackHttp);
  const completeXml = buildCompleteMultipartXml(uploadedEtags);
  const completeHeaders = { 'content-type': 'application/xml', ...filterOssHeaders(latestComplete?.headers) };

  let completeAmbiguous = false;
  let completeRes;
  try {
    completeRes = await fetchImpl(completeUrl, {
      method: 'POST',
      headers: completeHeaders,
      body: completeXml,
      redirect: 'error',
    });
  } catch {
    completeAmbiguous = true;
  }

  if (!completeAmbiguous && completeRes) {
    if (completeRes.status >= 200 && completeRes.status < 300) {
      const completeBody = await completeRes.text();
      if (!completeBody.includes('<CompleteMultipartUploadResult')) {
        throw new BotMcpError('oss_complete_invalid', 'OSS multipart complete response missing confirmation element');
      }
    } else if (completeRes.status >= 400 && completeRes.status < 500 && completeRes.status !== 408) {
      await bestEffortAbortUpload(latestAbort, fetchImpl, allowLoopbackHttp);
      throw new BotMcpError('oss_complete_failed', `OSS multipart complete rejected (HTTP ${completeRes.status})`);
    } else {
      // 5xx or 408 outcome is ambiguous: do NOT abort; verify via bot_file_upload_complete.
      completeAmbiguous = true;
    }
  }

  return callMcpTool(
    mcpUrl,
    'bot_file_upload_complete',
    { conversation_id: conversationId, upload_token: uploadToken },
    options
  );
}

export async function downloadConversationFile(mcpUrl, conversationId, fileId, outPath, options = {}) {
  const fetchImpl = options.fetchImpl ?? fetch;
  const allowLoopbackHttp = Boolean(options.allowLoopbackHttp);
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_DOWNLOAD_BYTES;

  const prepared = await callMcpTool(
    mcpUrl,
    'bot_file_download_prepare',
    { conversation_id: conversationId, file_id: fileId },
    options
  );
  const downloadUrl = validateOssSignedUrl(prepared?.download_url, 'download', allowLoopbackHttp);

  const res = await fetchImpl(downloadUrl, {
    method: 'GET',
    redirect: 'error',
  });
  if (res.status < 200 || res.status >= 300) {
    throw new BotMcpError('oss_download_failed', `OSS download failed (HTTP ${res.status})`);
  }

  const declaredLength = Number(res.headers.get('content-length'));
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    await res.body?.cancel?.().catch(() => {});
    throw new BotMcpError('download_too_large', `File exceeds maximum download size (${maxBytes} bytes)`);
  }

  const targetPath = path.resolve(outPath);
  if (fs.existsSync(targetPath) && fs.statSync(targetPath).isDirectory()) {
    await res.body?.cancel?.().catch(() => {});
    throw new BotMcpError('invalid_out_path', 'Output path must be a file, not a directory');
  }
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.part`;
  const writer = fs.createWriteStream(tmpPath, { flags: 'wx', mode: 0o600 });
  let streamErr = null;
  let closed = false;
  const closePromise = new Promise(resolve => {
    writer.once('close', () => {
      closed = true;
      resolve();
    });
  });
  writer.on('error', err => {
    if (!streamErr) streamErr = err;
  });
  const writeChunk = chunk =>
    new Promise((resolve, reject) => {
      if (streamErr) {
        reject(streamErr);
        return;
      }
      const onErr = err => reject(err);
      writer.once('error', onErr);
      writer.write(chunk, err => {
        writer.off('error', onErr);
        if (err || streamErr) reject(err || streamErr);
        else resolve();
      });
    });
  let totalBytes = 0;

  try {
    if (res.body && typeof res.body.getReader === 'function') {
      const reader = res.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          await reader.cancel();
          throw new BotMcpError('download_too_large', `File exceeded maximum download size (${maxBytes} bytes)`);
        }
        await writeChunk(Buffer.from(value));
      }
    } else {
      const buf = Buffer.from(await res.arrayBuffer());
      totalBytes = buf.byteLength;
      if (totalBytes > maxBytes) {
        throw new BotMcpError('download_too_large', `File exceeded maximum download size (${maxBytes} bytes)`);
      }
      await writeChunk(buf);
    }
    await new Promise((resolve, reject) => {
      if (streamErr) {
        reject(streamErr);
        return;
      }
      const onErr = err => reject(err);
      writer.once('error', onErr);
      writer.end(() => {
        writer.off('error', onErr);
        if (streamErr) reject(streamErr);
        else resolve();
      });
    });
    await closePromise;
    if (streamErr) throw streamErr;
    fs.renameSync(tmpPath, targetPath);
  } catch (err) {
    writer.destroy();
    if (!closed) await closePromise;
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      /* ignore */
    }
    throw err;
  }

  return {
    conversation_id: conversationId,
    file_id: fileId,
    filename: prepared.filename,
    size_bytes: totalBytes,
    saved_to: targetPath,
  };
}

const MAX_WAIT_SECONDS = 25;
const CLI_HELP_FLAGS = new Set(['--help', '-h']);

/**
 * 解析 Bot 子命令参数。值参数会消耗紧邻的 token，使正文和路径可使用选项同名的字面值。
 * @param {string[]} argv 子命令和参数。
 * @returns {object} 已解析的选项。
 * @throws {BotMcpError} 遇到非法参数时抛出。
 */
function parseCliArgs(argv) {
  const flags = { fileIds: [] };
  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new BotMcpError('invalid_arguments', `Missing value for ${arg}`);
      i += 1;
      return argv[i];
    };
    if (arg === '--mcp-url') flags.mcpUrl = next();
    else if (arg === '--browser' || arg === '--managed') {
      const mode = arg.slice(2);
      if (flags.loginMode && flags.loginMode !== mode) {
        throw new BotMcpError('invalid_arguments', 'Choose either --browser or --managed for Bot authorization');
      }
      flags.loginMode = mode;
    }
    else if (arg === '--text') flags.text = next();
    else if (arg === '--conversation-id') flags.conversationId = next();
    else if (arg === '--file-id') flags.fileIds.push(next());
    else if (arg === '--question-id') flags.questionId = next();
    else if (arg === '--reply-to') flags.replyTo = next();
    else if (arg === '--wait') {
      const raw = next().trim();
      const parsed = raw ? Number(raw) : Number.NaN;
      if (!Number.isFinite(parsed) || parsed < 0 || parsed > MAX_WAIT_SECONDS) {
        throw new BotMcpError('invalid_arguments', `--wait must be a number between 0 and ${MAX_WAIT_SECONDS}`);
      }
      flags.wait = parsed;
    }
    else if (arg === '--after') flags.after = next();
    else if (arg === '--page') flags.page = next();
    else if (arg === '--file') flags.file = next();
    else if (arg === '--mime') flags.mime = next();
    else if (arg === '--out') flags.out = next();
    else if (arg === '--max-bytes') {
      const raw = next().trim();
      const parsed = raw ? Number(raw) : Number.NaN;
      if (!Number.isFinite(parsed) || parsed <= 0) {
        throw new BotMcpError('invalid_arguments', '--max-bytes must be a positive number');
      }
      flags.maxBytes = parsed;
    }
    else if (arg === '--card-id') flags.cardId = next();
    else if (arg === '--action-id') flags.actionId = next();
    else if (arg === '--mode') flags.mode = next();
    else if (arg === '--bot-id') flags.botId = next();
    else throw new BotMcpError('invalid_arguments', `Unknown argument: ${arg}`);
  }
  return flags;
}

/**
 * 判断是否请求了子命令帮助，供 CLI 跳过在线更新检查并输出纯文本。
 * 先识别帮助再校验参数，便于用户在错误的命令末尾追加帮助。跳过取值选项的值，保留正文、路径等字面内容。
 * @param {string[]} argv 子命令和参数。
 * @returns {boolean} 帮助标志出现在选项位置时返回 true。
 */
export function isBotSubcommandHelp(argv) {
  if (!argv[0] || argv[0].startsWith('-')) return false;
  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--') break;
    if (CLI_HELP_FLAGS.has(arg)) return true;
    if (Object.hasOwn(CLI_VALUE_OPTION_DESCRIPTIONS, arg)) i += 1;
  }
  return false;
}

const CLI_VALUE_OPTION_DESCRIPTIONS = {
  '--mcp-url': 'The dedicated Bot MCP endpoint.',
  '--text': 'Message text. Supply text or at least one --file-id.',
  '--conversation-id': 'Bot conversation ID.',
  '--file-id': 'Bot file ID.',
  '--question-id': 'ID of the Bot question to answer.',
  '--reply-to': 'ID of the message to reply to.',
  '--wait': `Wait time in seconds, from 0 to ${MAX_WAIT_SECONDS} inclusive.`,
  '--after': 'Read after this cursor from the previous response.',
  '--page': 'Page cursor from the previous conversation listing.',
  '--card-id': 'ID of the connector card.',
  '--action-id': 'Connector card action ID, a 64-character lowercase hex string.',
  '--mode': 'Connector action: get_url, complete, or cancel.',
  '--bot-id': 'Bot ID from the desktop list returned by takeover.',
  '--file': 'Local file to upload.',
  '--mime': 'Override the upload MIME type.',
  '--out': 'Local path to write the downloaded file.',
  '--max-bytes': 'Maximum download size in bytes (default: 50 MiB).',
};

const CLI_SWITCH_OPTION_DESCRIPTIONS = {
  '--browser': 'Open a browser for authorization with a reachable local callback.',
  '--managed': 'Print a browser authorization URL for a Bot with a public callback.',
  '-h, --help': 'Display help for this command.',
};

/**
 * 复用命令组的用法清单，为单个子命令展示通用参数与该命令的选项。
 * @param {string} command 请求帮助的子命令。
 * @param {string[]} commands 命令组中的子命令用法。
 * @returns {string} 终端帮助文本。
 * @throws {BotMcpError} 子命令不存在时抛出。
 */
function formatBotSubcommandHelp(command, commands) {
  const synopsis = commands.find(usage => usage.split(' ', 1)[0] === command);
  if (!synopsis) throw new BotMcpError('unknown_command', `Unknown command: ${command}`);
  const authUsage = command === 'login' ? '' : ' [--browser | --managed]';
  const optionPattern = /--[a-z-]+/g;
  const options = new Set([
    '--mcp-url', ...(synopsis.match(optionPattern) ?? []), ...Object.keys(CLI_SWITCH_OPTION_DESCRIPTIONS),
  ]);
  // 用法中方括号表示可选项。从同一份用法提取必填项，避免与 Options 的标注不一致。
  const requiredOptions = new Set(['--mcp-url', ...(synopsis.replace(/\[[^\]]*\]/g, '').match(optionPattern) ?? [])]);
  const optionLines = Array.from(options, option => {
    const required = requiredOptions.has(option) ? 'Required. ' : '';
    const repeatable = command === 'ask' && option === '--file-id' ? ' Repeat for multiple attachments.' : '';
    const description = CLI_VALUE_OPTION_DESCRIPTIONS[option] ?? CLI_SWITCH_OPTION_DESCRIPTIONS[option];
    return `  ${option.padEnd(20)} ${required}${description}${repeatable}`;
  });
  return [
    `Usage: superun bot ${synopsis} --mcp-url <bot-mcp-url>${authUsage}`,
    '',
    'Options:',
    ...optionLines,
  ].join('\n');
}

/**
 * 执行一个 Bot 子命令。使用方式指令提供专属地址，CLI 将该地址用于鉴权与远端调用。
 * @param {string[]} argv 子命令和对应参数。
 * @param {{sessionsDir: string}} options 调用方提供的私有 Bot 会话目录。
 * @returns {Promise<unknown>} 登录状态、Bot 工具结果或命令帮助。
 * @throws {BotMcpError} 参数不合法或授权、传输、附件处理失败时抛出。
 */
export async function runCli(argv, options) {
  const [command] = argv;
  const groupHelp = !command || command === 'help' || command === '--help';
  const subcommandHelp = isBotSubcommandHelp(argv);
  if (groupHelp || subcommandHelp) {
    if (!subcommandHelp) parseCliArgs(argv);
    const help = {
      commands: [
        'login [--browser | --managed]',
        'whoami',
        'tools',
        'ask [--text <text>] [--conversation-id <id>] [--file-id <id>...] [--question-id <id>] [--reply-to <msgId>] [--wait <sec>]',
        'read --conversation-id <id> [--after <cursor>] [--wait <sec>]',
        'conversations [--page <cursor>]',
        'stop --conversation-id <id>',
        'connector --conversation-id <id> --card-id <id> --action-id <hex64> --mode <get_url|complete|cancel>',
        'takeover --conversation-id <id> [--bot-id <id>]',
        'upload --file <localPath> [--conversation-id <id>] [--mime <type>]',
        'download --conversation-id <id> --file-id <id> --out <localPath> [--max-bytes <n>]',
      ],
    };
    return groupHelp ? help : formatBotSubcommandHelp(command, help.commands);
  }

  const flags = parseCliArgs(argv);
  const mcpUrl = flags.mcpUrl;
  if (!mcpUrl) throw new BotMcpError('invalid_arguments', '--mcp-url is required');
  validateMcpUrl(mcpUrl, Boolean(options.allowLoopbackHttp));
  if (flags.loginMode) options = { ...options, loginMode: flags.loginMode };

  if (command === 'login') {
    const discovery = await discoverOAuthConfig(mcpUrl, options);
    const session = await runInteractiveLogin(mcpUrl, discovery, options);
    return { authenticated: true, resource: session.resource, scope: session.scope, expires_at: session.expires_at };
  }
  if (command === 'tools') return callMcpMethod(mcpUrl, 'tools/list', {}, options);
  if (command === 'whoami') return callMcpTool(mcpUrl, 'bot_whoami', {}, options);
  if (command === 'conversations') {
    const args = {};
    if (flags.page) args.page = flags.page;
    return callMcpTool(mcpUrl, 'bot_conversations_list', args, options);
  }
  if (command === 'stop') {
    if (!flags.conversationId) throw new BotMcpError('invalid_arguments', '--conversation-id is required');
    return callMcpTool(mcpUrl, 'bot_conversation_stop', { conversation_id: flags.conversationId }, options);
  }
  if (command === 'read') {
    if (!flags.conversationId) throw new BotMcpError('invalid_arguments', '--conversation-id is required');
    const args = { conversation_id: flags.conversationId };
    if (flags.after) args.after = flags.after;
    if (Number.isFinite(flags.wait)) args.wait_seconds = flags.wait;
    return callMcpTool(mcpUrl, 'bot_messages_read', args, options);
  }
  if (command === 'ask') {
    const args = {};
    if (typeof flags.text === 'string') args.text = flags.text;
    if (flags.conversationId) args.conversation_id = flags.conversationId;
    if (flags.fileIds.length) args.file_ids = flags.fileIds;
    if (flags.questionId) args.question_id = flags.questionId;
    if (flags.replyTo) args.reply_to_message_id = flags.replyTo;
    if (Number.isFinite(flags.wait)) args.wait_seconds = flags.wait;
    if (!args.text && !args.file_ids?.length) {
      throw new BotMcpError('invalid_arguments', 'ask requires --text or at least one --file-id');
    }
    return callMcpTool(mcpUrl, 'bot_ask', args, options);
  }
  if (command === 'connector') {
    if (!flags.conversationId || !flags.cardId || !flags.actionId || !flags.mode) {
      throw new BotMcpError(
        'invalid_arguments',
        'connector requires --conversation-id, --card-id, --action-id, and --mode'
      );
    }
    if (!ACTION_ID_RE.test(flags.actionId)) {
      throw new BotMcpError('invalid_arguments', '--action-id must be a 64-char lowercase hex string');
    }
    if (!CONNECTOR_MODES.has(flags.mode)) {
      throw new BotMcpError('invalid_arguments', '--mode must be one of get_url, complete, cancel');
    }
    return callMcpTool(
      mcpUrl,
      'bot_connector_card_action',
      {
        conversation_id: flags.conversationId,
        card_id: flags.cardId,
        action_id: flags.actionId,
        mode: flags.mode,
      },
      options
    );
  }
  if (command === 'takeover') {
    if (!flags.conversationId) throw new BotMcpError('invalid_arguments', '--conversation-id is required');
    const args = { conversation_id: flags.conversationId };
    if (flags.botId) args.bot_id = flags.botId;
    return callMcpTool(mcpUrl, 'bot_desktop_takeover', args, options);
  }
  if (command === 'upload') {
    if (!flags.file) throw new BotMcpError('invalid_arguments', 'upload requires --file');
    return uploadLocalFile(mcpUrl, flags.file, {
      ...options,
      conversationId: flags.conversationId,
      mimeType: flags.mime,
    });
  }
  if (command === 'download') {
    if (!flags.conversationId || !flags.fileIds[0] || !flags.out) {
      throw new BotMcpError('invalid_arguments', 'download requires --conversation-id, --file-id, and --out');
    }
    return downloadConversationFile(mcpUrl, flags.conversationId, flags.fileIds[0], flags.out, {
      ...options,
      maxBytes: Number.isFinite(flags.maxBytes) ? flags.maxBytes : undefined,
    });
  }
  throw new BotMcpError('unknown_command', `Unknown command: ${command}`);
}
