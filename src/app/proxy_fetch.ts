import * as http from 'node:http';
import * as https from 'node:https';
import * as net from 'node:net';
import * as tls from 'node:tls';
import { brotliDecompressSync, gunzipSync, inflateSync } from 'node:zlib';

export const SUPPORTED_PROXY_PROTOCOLS = new Set([
  'http:',
  'https:',
  'socks5:',
  'socks5h:',
  'socks:',
]);

const DEFAULT_CONNECT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_REDIRECTS = 10;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);

const SOCKS5_REPLY_REASONS: Readonly<Record<number, string>> = {
  0x01: 'general SOCKS server failure',
  0x02: 'connection not allowed by ruleset',
  0x03: 'network unreachable',
  0x04: 'host unreachable',
  0x05: 'connection refused',
  0x06: 'TTL expired',
  0x07: 'command not supported',
  0x08: 'address type not supported',
};

export interface CreateProxyFetchOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly proxy?: string;
  readonly baseFetch?: typeof globalThis.fetch;
  readonly maxRedirects?: number;
  readonly connectTimeoutMs?: number;
  readonly tlsOptions?: Pick<tls.ConnectionOptions, 'ca' | 'rejectUnauthorized'>;
}

export interface ConnectSocks5TunnelOptions {
  readonly proxyUrl: string;
  readonly targetHost: string;
  readonly targetPort: number;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export function isSocks5Protocol(protocol: string): boolean {
  return protocol === 'socks5:' || protocol === 'socks5h:' || protocol === 'socks:';
}

function stripIpv6Brackets(hostname: string): string {
  if (hostname.startsWith('[') && hostname.endsWith(']')) {
    return hostname.slice(1, -1);
  }
  return hostname;
}

function decodeProxyComponent(raw: string, fieldName: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new Error(`Invalid percent-encoding in SOCKS5 proxy ${fieldName}`);
  }
}

export function validateProxyUrl(raw: string): URL {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error('Proxy URL must not be empty');
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Malformed proxy URL: ${trimmed}`);
  }

  if (!SUPPORTED_PROXY_PROTOCOLS.has(parsed.protocol)) {
    const supported = Array.from(SUPPORTED_PROXY_PROTOCOLS)
      .map(p => p.slice(0, -1))
      .join(', ');
    throw new Error(
      `Unsupported proxy protocol "${parsed.protocol.slice(0, -1)}" (supported: ${supported})`,
    );
  }

  if (!parsed.hostname) {
    throw new Error(`Proxy URL is missing hostname: ${redactProxyUrl(trimmed)}`);
  }

  if (parsed.port) {
    if (!/^\d+$/.test(parsed.port)) {
      throw new Error(`Invalid proxy port in URL: ${redactProxyUrl(trimmed)}`);
    }
    const portNum = Number(parsed.port);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      throw new Error(`Proxy port out of range (1-65535): ${parsed.port}`);
    }
  }

  if (isSocks5Protocol(parsed.protocol) && (parsed.username || parsed.password)) {
    const username = decodeProxyComponent(parsed.username, 'username');
    const password = decodeProxyComponent(parsed.password, 'password');
    if (Buffer.byteLength(username, 'utf8') > 255) {
      throw new Error('SOCKS5 proxy username exceeds 255 UTF-8 bytes');
    }
    if (Buffer.byteLength(password, 'utf8') > 255) {
      throw new Error('SOCKS5 proxy password exceeds 255 UTF-8 bytes');
    }
  }

  return parsed;
}

export function redactProxyUrl(raw: string): string {
  const trimmed = raw.trim();
  try {
    const parsed = new URL(trimmed);
    if (parsed.username || parsed.password) {
      parsed.username = '***';
      parsed.password = parsed.password ? '***' : '';
    }
    return parsed.toString();
  } catch {
    // Strip credentials before '@' in fallback if URL construction failed after scheme.
    return trimmed.replace(/^([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)[^/@]+@/, '$1***@');
  }
}

interface ParsedNoProxyToken {
  readonly host: string;
  readonly port?: string;
}

function parseNoProxyToken(token: string): ParsedNoProxyToken | null {
  const bracketedMatch = /^\[([^\]]+)\](?::(\d+))?$/.exec(token);
  if (bracketedMatch) {
    return {
      host: bracketedMatch[1]!.toLowerCase(),
      ...(bracketedMatch[2] ? { port: bracketedMatch[2] } : {}),
    };
  }

  const firstColon = token.indexOf(':');
  const lastColon = token.lastIndexOf(':');
  if (firstColon !== -1 && firstColon === lastColon) {
    const host = token.slice(0, firstColon);
    const port = token.slice(firstColon + 1);
    if (!host) return null;
    if (port && !/^\d+$/.test(port)) return null;
    return {
      host: host.toLowerCase(),
      ...(port ? { port } : {}),
    };
  }

  return { host: token.toLowerCase() };
}

export function isNoProxyMatch(targetUrl: URL, noProxyValue?: string): boolean {
  if (!noProxyValue) return false;
  const tokens = noProxyValue
    .split(',')
    .map(t => t.trim())
    .filter(Boolean);
  if (tokens.length === 0) return false;

  const targetHost = stripIpv6Brackets(targetUrl.hostname.toLowerCase());
  const effectivePort =
    targetUrl.port ||
    (targetUrl.protocol === 'https:' ? '443' : targetUrl.protocol === 'http:' ? '80' : '');

  for (const rawToken of tokens) {
    if (rawToken === '*') return true;
    const parsed = parseNoProxyToken(rawToken);
    if (!parsed) continue;
    if (parsed.port !== undefined && parsed.port !== effectivePort) {
      continue;
    }

    const tokenHost = parsed.host;
    if (tokenHost.startsWith('.')) {
      const bare = tokenHost.slice(1);
      if (bare && (targetHost === bare || targetHost.endsWith(`.${bare}`))) {
        return true;
      }
      continue;
    }

    if (targetHost === tokenHost) {
      return true;
    }

    if (net.isIP(targetHost) === 6 && net.isIP(tokenHost) === 6) {
      try {
        if (encodeIpv6Bytes(targetHost).equals(encodeIpv6Bytes(tokenHost))) {
          return true;
        }
      } catch {
        // Ignore malformed IPv6 token
      }
      continue;
    }

    if (!net.isIP(targetHost) && !net.isIP(tokenHost) && targetHost.endsWith(`.${tokenHost}`)) {
      return true;
    }
  }

  return false;
}

export function resolveProxyForUrl(
  targetUrl: URL,
  env: Readonly<Record<string, string | undefined>>,
  explicitProxy?: string,
): string | null {
  const explicit = explicitProxy?.trim();
  if (explicit) {
    return explicit;
  }

  const noProxy = env['NO_PROXY'] ?? env['no_proxy'];
  if (isNoProxyMatch(targetUrl, noProxy)) {
    return null;
  }

  if (targetUrl.protocol === 'https:') {
    return (
      env['HTTPS_PROXY']?.trim() ||
      env['https_proxy']?.trim() ||
      env['ALL_PROXY']?.trim() ||
      env['all_proxy']?.trim() ||
      null
    );
  }

  if (targetUrl.protocol === 'http:') {
    return (
      env['HTTP_PROXY']?.trim() ||
      env['http_proxy']?.trim() ||
      env['ALL_PROXY']?.trim() ||
      env['all_proxy']?.trim() ||
      null
    );
  }

  return null;
}

function parseIpv4Bytes(ip: string): Buffer | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  const buf = Buffer.allocUnsafe(4);
  for (let i = 0; i < 4; i++) {
    const part = parts[i]!;
    if (!/^\d+$/.test(part)) return null;
    const num = Number(part);
    if (num < 0 || num > 255) return null;
    buf[i] = num;
  }
  return buf;
}

export function encodeIpv6Bytes(ip: string): Buffer {
  let clean = stripIpv6Brackets(ip.trim());
  const zoneIdx = clean.indexOf('%');
  if (zoneIdx !== -1) {
    clean = clean.slice(0, zoneIdx);
  }

  const lastColon = clean.lastIndexOf(':');
  if (lastColon !== -1) {
    const tail = clean.slice(lastColon + 1);
    if (tail.includes('.')) {
      const v4 = parseIpv4Bytes(tail);
      if (!v4) {
        throw new Error(`Invalid IPv4-mapped IPv6 address: ${ip}`);
      }
      const hi = ((v4[0]! << 8) | v4[1]!).toString(16);
      const lo = ((v4[2]! << 8) | v4[3]!).toString(16);
      clean = `${clean.slice(0, lastColon + 1)}${hi}:${lo}`;
    }
  }

  const doubleColonSplit = clean.split('::');
  if (doubleColonSplit.length > 2) {
    throw new Error(`Invalid IPv6 address (multiple ::): ${ip}`);
  }

  let groups: string[];
  if (doubleColonSplit.length === 2) {
    const leftRaw = doubleColonSplit[0]!;
    const rightRaw = doubleColonSplit[1]!;
    const left = leftRaw ? leftRaw.split(':') : [];
    const right = rightRaw ? rightRaw.split(':') : [];
    const missing = 8 - (left.length + right.length);
    if (missing < 1) {
      throw new Error(`Invalid IPv6 address group count: ${ip}`);
    }
    groups = [...left, ...Array<string>(missing).fill('0'), ...right];
  } else {
    groups = clean.split(':');
    if (groups.length !== 8) {
      throw new Error(`Invalid IPv6 address group count: ${ip}`);
    }
  }

  const out = Buffer.allocUnsafe(16);
  for (let i = 0; i < 8; i++) {
    const g = groups[i]!;
    if (!/^[0-9a-fA-F]{1,4}$/.test(g)) {
      throw new Error(`Invalid IPv6 hex group "${g}" in address: ${ip}`);
    }
    out.writeUInt16BE(parseInt(g, 16), i * 2);
  }
  return out;
}

class SocketByteReader {
  private buffer: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  private pending: {
    need: number;
    resolve: (chunk: Buffer) => void;
    reject: (err: Error) => void;
  } | null = null;
  private fatalError: Error | null = null;
  private closed = false;

  constructor(private readonly socket: net.Socket) {
    socket.on('data', this.onData);
    socket.on('error', this.onError);
    socket.on('end', this.onEnd);
    socket.on('close', this.onClose);
  }

  private readonly onData = (chunk: Buffer | string): void => {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
    if (buf.length === 0) return;
    this.buffer = this.buffer.length === 0 ? buf : Buffer.concat([this.buffer, buf]);
    this.tryResolve();
  };

  private readonly onError = (err: Error): void => {
    this.fail(err);
  };

  private readonly onEnd = (): void => {
    this.closed = true;
    this.fail(new Error('SOCKS5 proxy closed connection unexpectedly'));
  };

  private readonly onClose = (): void => {
    this.closed = true;
    this.fail(new Error('SOCKS5 proxy closed connection unexpectedly'));
  };

  private fail(err: Error): void {
    if (!this.fatalError) {
      this.fatalError = err;
    }
    if (this.pending) {
      const { reject } = this.pending;
      this.pending = null;
      reject(this.fatalError);
    }
  }

  private tryResolve(): void {
    if (!this.pending) return;
    if (this.buffer.length < this.pending.need) return;
    const { need, resolve } = this.pending;
    this.pending = null;
    const result = this.buffer.subarray(0, need);
    this.buffer = this.buffer.subarray(need);
    resolve(result);
  }

  readExact(n: number): Promise<Buffer> {
    if (n === 0) return Promise.resolve(Buffer.alloc(0));
    if (this.buffer.length >= n) {
      const result = this.buffer.subarray(0, n);
      this.buffer = this.buffer.subarray(n);
      return Promise.resolve(result);
    }
    if (this.fatalError) {
      return Promise.reject(this.fatalError);
    }
    if (this.closed) {
      return Promise.reject(new Error('SOCKS5 proxy closed connection unexpectedly'));
    }
    if (this.pending) {
      return Promise.reject(new Error('Concurrent SOCKS5 socket reads are not supported'));
    }
    return new Promise<Buffer>((resolve, reject) => {
      this.pending = { need: n, resolve, reject };
    });
  }

  detach(): void {
    this.socket.off('data', this.onData);
    this.socket.off('error', this.onError);
    this.socket.off('end', this.onEnd);
    this.socket.off('close', this.onClose);
    if (this.buffer.length > 0) {
      const remaining = this.buffer;
      this.buffer = Buffer.alloc(0);
      this.socket.pause();
      this.socket.unshift(remaining);
    }
  }
}

function createAbortError(reason?: unknown): Error {
  if (reason instanceof Error) return reason;
  const err = new Error(typeof reason === 'string' && reason ? reason : 'The operation was aborted');
  err.name = 'AbortError';
  return err;
}

function writeSocketAsync(socket: net.Socket, data: Uint8Array): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    socket.write(data, err => {
      if (err) reject(err);
      else resolve();
    });
  });
}

function encodeSocks5ConnectPacket(targetHost: string, targetPort: number): Buffer {
  const host = stripIpv6Brackets(targetHost.trim());
  if (!host) {
    throw new Error('Target host for SOCKS5 CONNECT must not be empty');
  }
  if (!Number.isInteger(targetPort) || targetPort < 1 || targetPort > 65535) {
    throw new Error(`Invalid target port for SOCKS5 CONNECT: ${targetPort}`);
  }

  const ipKind = net.isIP(host);
  let atyp: number;
  let addrBytes: Buffer;

  if (ipKind === 4) {
    atyp = 0x01;
    const v4 = parseIpv4Bytes(host);
    if (!v4) throw new Error(`Invalid IPv4 target host: ${host}`);
    addrBytes = v4;
  } else if (ipKind === 6) {
    atyp = 0x04;
    addrBytes = encodeIpv6Bytes(host);
  } else {
    atyp = 0x03;
    const hostBuf = Buffer.from(host, 'utf8');
    if (hostBuf.length > 255) {
      throw new Error(`Target hostname exceeds 255 bytes for SOCKS5: ${host}`);
    }
    addrBytes = Buffer.concat([Buffer.from([hostBuf.length]), hostBuf]);
  }

  const header = Buffer.from([0x05, 0x01, 0x00, atyp]);
  const portBuf = Buffer.allocUnsafe(2);
  portBuf.writeUInt16BE(targetPort, 0);
  return Buffer.concat([header, addrBytes, portBuf]);
}

export async function connectSocks5Tunnel(
  options: ConnectSocks5TunnelOptions,
): Promise<net.Socket> {
  const { proxyUrl, targetHost, targetPort, timeoutMs = DEFAULT_CONNECT_TIMEOUT_MS, signal } = options;

  if (signal?.aborted) {
    throw createAbortError(signal.reason);
  }

  const parsedProxy = validateProxyUrl(proxyUrl);
  if (!isSocks5Protocol(parsedProxy.protocol)) {
    throw new Error(`Expected a SOCKS5 proxy URL, got: ${redactProxyUrl(proxyUrl)}`);
  }

  const redactedProxy = redactProxyUrl(proxyUrl);
  const proxyHost = stripIpv6Brackets(parsedProxy.hostname);
  const proxyPort = parsedProxy.port ? Number(parsedProxy.port) : 1080;
  const hasCredentials = parsedProxy.username !== '' || parsedProxy.password !== '';
  const username = hasCredentials ? decodeProxyComponent(parsedProxy.username, 'username') : '';
  const password = hasCredentials ? decodeProxyComponent(parsedProxy.password, 'password') : '';

  const socket = net.createConnection({ host: proxyHost, port: proxyPort });
  const reader = new SocketByteReader(socket);

  let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
  let cleanupListeners: (() => void) | undefined;

  const lifecycleRace = new Promise<never>((_resolve, reject) => {
    const onTimeout = (): void => {
      const err = new Error(`SOCKS5 proxy connection timed out after ${timeoutMs}ms (${redactedProxy})`);
      socket.destroy(err);
      reject(err);
    };

    const onAbort = (): void => {
      const err = createAbortError(signal?.reason);
      socket.destroy(err);
      reject(err);
    };

    if (timeoutMs > 0) {
      timeoutTimer = setTimeout(onTimeout, timeoutMs);
    }
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    cleanupListeners = () => {
      if (timeoutTimer !== undefined) {
        clearTimeout(timeoutTimer);
        timeoutTimer = undefined;
      }
      if (signal) {
        signal.removeEventListener('abort', onAbort);
      }
    };
  });

  const performHandshake = async (): Promise<net.Socket> => {
    await new Promise<void>((resolve, reject) => {
      const onConnect = (): void => {
        socket.off('error', onError);
        resolve();
      };
      const onError = (err: Error): void => {
        socket.off('connect', onConnect);
        reject(new Error(`Failed to connect to SOCKS5 proxy ${redactedProxy}: ${err.message}`));
      };
      socket.once('connect', onConnect);
      socket.once('error', onError);
    });

    const greeting = hasCredentials
      ? Buffer.from([0x05, 0x02, 0x00, 0x02])
      : Buffer.from([0x05, 0x01, 0x00]);
    await writeSocketAsync(socket, greeting);

    const methodReply = await reader.readExact(2);
    const ver = methodReply[0]!;
    const method = methodReply[1]!;
    if (ver !== 0x05) {
      throw new Error(`Invalid SOCKS version ${ver} from proxy ${redactedProxy}`);
    }

    if (method === 0xff) {
      throw new Error(`SOCKS5 proxy ${redactedProxy} rejected all offered authentication methods`);
    }

    if (method === 0x02) {
      if (!hasCredentials) {
        throw new Error(`SOCKS5 proxy ${redactedProxy} requested username/password auth, but no credentials were provided`);
      }
      const userBuf = Buffer.from(username, 'utf8');
      const passBuf = Buffer.from(password, 'utf8');
      const authPacket = Buffer.concat([
        Buffer.from([0x01, userBuf.length]),
        userBuf,
        Buffer.from([passBuf.length]),
        passBuf,
      ]);
      await writeSocketAsync(socket, authPacket);

      const authReply = await reader.readExact(2);
      const authVer = authReply[0]!;
      const authStatus = authReply[1]!;
      if (authVer !== 0x01) {
        throw new Error(`Invalid SOCKS5 auth subnegotiation version ${authVer} from ${redactedProxy}`);
      }
      if (authStatus !== 0x00) {
        throw new Error(`SOCKS5 authentication failed for ${redactedProxy} (status: ${authStatus})`);
      }
    } else if (method !== 0x00) {
      throw new Error(`SOCKS5 proxy ${redactedProxy} selected unsupported auth method 0x${method.toString(16)}`);
    }

    const connectReq = encodeSocks5ConnectPacket(targetHost, targetPort);
    await writeSocketAsync(socket, connectReq);

    const connectReplyHead = await reader.readExact(4);
    const repVer = connectReplyHead[0]!;
    const repCode = connectReplyHead[1]!;
    const repAtyp = connectReplyHead[3]!;
    if (repVer !== 0x05) {
      throw new Error(`Invalid SOCKS5 CONNECT reply version ${repVer} from ${redactedProxy}`);
    }

    if (repCode !== 0x00) {
      const reason = SOCKS5_REPLY_REASONS[repCode] ?? `unknown error code 0x${repCode.toString(16)}`;
      throw new Error(
        `SOCKS5 CONNECT to ${targetHost}:${targetPort} via ${redactedProxy} failed: ${reason} (rep=0x${repCode.toString(16).padStart(2, '0')})`,
      );
    }

    if (repAtyp === 0x01) {
      await reader.readExact(6);
    } else if (repAtyp === 0x03) {
      const lenBuf = await reader.readExact(1);
      await reader.readExact(lenBuf[0]! + 2);
    } else if (repAtyp === 0x04) {
      await reader.readExact(18);
    } else {
      throw new Error(`SOCKS5 proxy ${redactedProxy} returned unsupported BND.ATYP 0x${repAtyp.toString(16)}`);
    }

    reader.detach();
    return socket;
  };

  const handshakePromise = performHandshake();
  // Prevent unhandled rejection if lifecycleRace settles first (timeout or abort).
  handshakePromise.catch(() => {});

  try {
    const established = await Promise.race([handshakePromise, lifecycleRace]);
    cleanupListeners?.();
    return established;
  } catch (err) {
    cleanupListeners?.();
    reader.detach();
    socket.destroy();
    throw err;
  }
}

class TunnelHttpsAgent extends https.Agent {
  constructor(
    private readonly tunnelSocket: net.Socket,
    private readonly tlsServername: string | undefined,
    private readonly tlsOptions?: Pick<tls.ConnectionOptions, 'ca' | 'rejectUnauthorized'>,
  ) {
    super({ keepAlive: false });
  }

  override createConnection(): net.Socket {
    return tls.connect({
      socket: this.tunnelSocket,
      ...(this.tlsServername ? { servername: this.tlsServername } : {}),
      rejectUnauthorized: this.tlsOptions?.rejectUnauthorized ?? true,
      ...(this.tlsOptions?.ca !== undefined ? { ca: this.tlsOptions.ca } : {}),
    });
  }
}

class TunnelHttpAgent extends http.Agent {
  constructor(private readonly tunnelSocket: net.Socket) {
    super({ keepAlive: false });
  }

  override createConnection(): net.Socket {
    return this.tunnelSocket;
  }
}

function incomingHeadersToWebHeaders(rawHeaders: http.IncomingHttpHeaders): Headers {
  const headers = new Headers();
  for (const [key, value] of Object.entries(rawHeaders)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const item of value) {
        headers.append(key, item);
      }
    } else {
      headers.append(key, value);
    }
  }
  return headers;
}

function decompressResponseBuffer(buf: Buffer, encodingHeader: string | null): Buffer {
  if (!encodingHeader || buf.length === 0) return buf;
  const encodings = encodingHeader
    .split(',')
    .map(e => e.trim().toLowerCase())
    .filter(e => e && e !== 'identity');

  let out = buf;
  for (let i = encodings.length - 1; i >= 0; i--) {
    const enc = encodings[i]!;
    if (enc === 'gzip' || enc === 'x-gzip') {
      out = gunzipSync(out);
    } else if (enc === 'deflate') {
      out = inflateSync(out);
    } else if (enc === 'br') {
      out = brotliDecompressSync(out);
    }
  }
  return out;
}

function setResponseUrl(response: Response, url: string): Response {
  if (!response.url) {
    Object.defineProperty(response, 'url', {
      value: url,
      configurable: true,
    });
  }
  return response;
}

interface ExecuteNodeHttpHopOptions {
  readonly url: URL;
  readonly method: string;
  readonly headers: Headers;
  readonly body?: Uint8Array;
  readonly tunnelSocket?: net.Socket;
  readonly signal?: AbortSignal;
  readonly tlsOptions?: Pick<tls.ConnectionOptions, 'ca' | 'rejectUnauthorized'>;
}

async function executeNodeHttpHop(options: ExecuteNodeHttpHopOptions): Promise<Response> {
  const { url, method, headers, body, tunnelSocket, signal, tlsOptions } = options;

  if (signal?.aborted) {
    tunnelSocket?.destroy();
    throw createAbortError(signal.reason);
  }

  const isHttps = url.protocol === 'https:';
  const hostname = stripIpv6Brackets(url.hostname);
  const port = url.port ? Number(url.port) : isHttps ? 443 : 80;
  const path = `${url.pathname || '/'}${url.search}`;
  const tlsServername = net.isIP(hostname) ? undefined : hostname;

  const outgoingHeaders: Record<string, string> = {};
  headers.forEach((value, key) => {
    outgoingHeaders[key] = value;
  });
  if (!headers.has('accept-encoding')) {
    outgoingHeaders['accept-encoding'] = 'identity';
  }
  outgoingHeaders['connection'] = 'close';
  if (body && !headers.has('content-length')) {
    outgoingHeaders['content-length'] = String(body.byteLength);
  }

  let agent: http.Agent | https.Agent | undefined;
  if (tunnelSocket) {
    agent = isHttps
      ? new TunnelHttpsAgent(tunnelSocket, tlsServername, tlsOptions)
      : new TunnelHttpAgent(tunnelSocket);
  }

  return new Promise<Response>((resolve, reject) => {
    let settled = false;
    const cleanup = (): void => {
      if (signal) {
        signal.removeEventListener('abort', onAbort);
      }
      agent?.destroy();
    };

    const finishError = (err: Error): void => {
      if (settled) return;
      settled = true;
      cleanup();
      tunnelSocket?.destroy();
      reject(err);
    };

    const reqOptions: https.RequestOptions = {
      hostname,
      port,
      path,
      method,
      headers: outgoingHeaders,
      agent: agent ?? false,
      ...(isHttps && !tunnelSocket && tlsServername ? { servername: tlsServername } : {}),
      ...(isHttps && !tunnelSocket && tlsOptions ? tlsOptions : {}),
    };

    const req = isHttps
      ? https.request(reqOptions)
      : http.request(reqOptions);

    const onAbort = (): void => {
      const err = createAbortError(signal?.reason);
      req.destroy(err);
      finishError(err);
    };

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    req.on('error', err => {
      finishError(err instanceof Error ? err : new Error(String(err)));
    });

    req.on('response', res => {
      const chunks: Buffer[] = [];
      res.on('data', chunk => {
        chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : Buffer.from(chunk));
      });
      res.on('error', err => {
        finishError(err instanceof Error ? err : new Error(String(err)));
      });
      res.on('end', () => {
        if (settled) return;
        settled = true;
        cleanup();

        const status = res.statusCode ?? 200;
        const statusText = res.statusMessage ?? '';
        const webHeaders = incomingHeadersToWebHeaders(res.headers);
        const contentEncoding = webHeaders.get('content-encoding');
        let rawBody: Buffer = Buffer.concat(chunks);

        try {
          if (contentEncoding && !NULL_BODY_STATUSES.has(status) && method.toUpperCase() !== 'HEAD') {
            rawBody = decompressResponseBuffer(rawBody, contentEncoding);
            webHeaders.delete('content-encoding');
            webHeaders.delete('content-length');
          }
        } catch (err) {
          reject(err instanceof Error ? err : new Error(String(err)));
          return;
        }

        const isNullBody = NULL_BODY_STATUSES.has(status) || method.toUpperCase() === 'HEAD';
        const responseBody = isNullBody ? null : new Uint8Array(rawBody);
        const response = new Response(responseBody, {
          status,
          statusText,
          headers: webHeaders,
        });
        resolve(setResponseUrl(response, url.toString()));
      });
    });

    if (body && body.byteLength > 0) {
      req.write(body);
    }
    req.end();
  });
}

async function normalizeFetchRequest(
  input: string | URL | Request,
  init?: RequestInit,
): Promise<{
  url: URL;
  method: string;
  headers: Headers;
  body?: Uint8Array<ArrayBuffer>;
  redirect: RequestRedirect;
  signal?: AbortSignal;
}> {
  if (input instanceof Request) {
    const url = new URL(input.url);
    const method = (init?.method ?? input.method ?? 'GET').toUpperCase();
    const headers = new Headers(init?.headers ?? input.headers);
    const redirect = init?.redirect ?? input.redirect ?? 'follow';
    const signal = init?.signal ?? input.signal;

    let body: Uint8Array<ArrayBuffer> | undefined;
    if (init?.body !== undefined && init.body !== null) {
      body = await normalizeBody(init.body);
    } else if (input.body !== null) {
      body = new Uint8Array(await input.arrayBuffer());
    }

    return {
      url,
      method,
      headers,
      ...(body !== undefined ? { body } : {}),
      redirect,
      ...(signal ? { signal } : {}),
    };
  }

  const url = input instanceof URL ? new URL(input.toString()) : new URL(input);
  const method = (init?.method ?? 'GET').toUpperCase();
  const headers = new Headers(init?.headers);
  const redirect = init?.redirect ?? 'follow';
  const signal = init?.signal ?? undefined;
  const body =
    init?.body !== undefined && init.body !== null
      ? await normalizeBody(init.body)
      : undefined;

  return {
    url,
    method,
    headers,
    ...(body !== undefined ? { body } : {}),
    redirect,
    ...(signal ? { signal } : {}),
  };
}

function toArrayBufferUint8(view: ArrayBufferView): Uint8Array<ArrayBuffer> {
  const copy = new Uint8Array(view.byteLength);
  copy.set(new Uint8Array(view.buffer, view.byteOffset, view.byteLength));
  return copy;
}

async function normalizeBody(
  body: NonNullable<RequestInit['body']>,
): Promise<Uint8Array<ArrayBuffer>> {
  if (typeof body === 'string') {
    return new TextEncoder().encode(body);
  }
  if (ArrayBuffer.isView(body)) {
    return toArrayBufferUint8(body);
  }
  if (body instanceof ArrayBuffer) {
    return new Uint8Array(body);
  }
  if (body instanceof URLSearchParams) {
    return new TextEncoder().encode(body.toString());
  }
  if (typeof Blob !== 'undefined' && body instanceof Blob) {
    return new Uint8Array(await body.arrayBuffer());
  }
  return new Uint8Array(await new Response(body).arrayBuffer());
}

function hasProcessEnvProxyForProtocol(protocol: string): boolean {
  if (protocol === 'https:') {
    return Boolean(
      process.env['HTTPS_PROXY']?.trim() || process.env['https_proxy']?.trim(),
    );
  }
  if (protocol === 'http:') {
    return Boolean(
      process.env['HTTP_PROXY']?.trim() || process.env['http_proxy']?.trim(),
    );
  }
  return false;
}

export function createProxyAwareFetch(
  options: CreateProxyFetchOptions = {},
): typeof globalThis.fetch {
  const env = options.env ?? process.env;
  const explicitProxy = options.proxy;
  const baseFetch = options.baseFetch ?? globalThis.fetch;
  const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  const connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
  const tlsOptions = options.tlsOptions;

  const proxyFetch = async (
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    const normalized = await normalizeFetchRequest(input, init);
    let currentUrl = normalized.url;
    let method = normalized.method;
    const headers = normalized.headers;
    let body = normalized.body;
    const redirectMode = normalized.redirect;
    const signal = normalized.signal;

    let redirectCount = 0;

    while (true) {
      const proxyUrl = resolveProxyForUrl(currentUrl, env, explicitProxy);
      let res: Response;

      if (proxyUrl) {
        const parsedProxy = validateProxyUrl(proxyUrl);
        if (isSocks5Protocol(parsedProxy.protocol)) {
          const targetHost = stripIpv6Brackets(currentUrl.hostname);
          const targetPort = currentUrl.port
            ? Number(currentUrl.port)
            : currentUrl.protocol === 'https:'
              ? 443
              : 80;
          const tunnelSocket = await connectSocks5Tunnel({
            proxyUrl,
            targetHost,
            targetPort,
            timeoutMs: connectTimeoutMs,
            ...(signal ? { signal } : {}),
          });
          res = await executeNodeHttpHop({
            url: currentUrl,
            method,
            headers,
            ...(body !== undefined ? { body } : {}),
            tunnelSocket,
            ...(signal ? { signal } : {}),
            ...(tlsOptions ? { tlsOptions } : {}),
          });
        } else {
          res = await baseFetch(currentUrl.toString(), {
            method,
            headers,
            ...(body !== undefined ? { body } : {}),
            ...(signal ? { signal } : {}),
            redirect: 'manual',
            proxy: proxyUrl,
          } as RequestInit);
        }
      } else if (options.baseFetch) {
        res = await options.baseFetch(currentUrl.toString(), {
          method,
          headers,
          ...(body !== undefined ? { body } : {}),
          ...(signal ? { signal } : {}),
          redirect: 'manual',
        });
      } else if (hasProcessEnvProxyForProtocol(currentUrl.protocol)) {
        // Bypass Bun's env proxy handling via node:http/https when NO_PROXY matched,
        // avoiding UnsupportedProxyProtocol if process.env holds a socks5:// URL.
        res = await executeNodeHttpHop({
          url: currentUrl,
          method,
          headers,
          ...(body !== undefined ? { body } : {}),
          ...(signal ? { signal } : {}),
          ...(tlsOptions ? { tlsOptions } : {}),
        });
      } else {
        res = await globalThis.fetch(currentUrl.toString(), {
          method,
          headers,
          ...(body !== undefined ? { body } : {}),
          ...(signal ? { signal } : {}),
          redirect: 'manual',
        });
      }

      const location = res.headers.get('location');
      if (!REDIRECT_STATUSES.has(res.status) || !location) {
        return setResponseUrl(res, currentUrl.toString());
      }

      if (redirectMode === 'manual') {
        return setResponseUrl(res, currentUrl.toString());
      }

      if (redirectMode === 'error') {
        throw new TypeError(`Unexpected redirect (HTTP ${res.status}) for ${currentUrl.toString()}`);
      }

      redirectCount += 1;
      if (redirectCount > maxRedirects) {
        throw new TypeError(`Exceeded maximum redirect count (${maxRedirects}) fetching ${currentUrl.toString()}`);
      }

      // Drain unread response body before following the next hop.
      try {
        await res.body?.cancel();
      } catch {
        // Ignore body cancel failures on redirect responses.
      }

      const nextUrl = new URL(location, currentUrl);
      if (nextUrl.origin !== currentUrl.origin) {
        headers.delete('authorization');
      }
      headers.delete('host');

      if (
        res.status === 303 ||
        ((res.status === 301 || res.status === 302) && method === 'POST')
      ) {
        method = 'GET';
        body = undefined;
        headers.delete('content-length');
        headers.delete('content-type');
      }

      currentUrl = nextUrl;
    }
  };

  return Object.assign(proxyFetch, {
    preconnect: globalThis.fetch.preconnect?.bind(globalThis.fetch),
  }) as typeof globalThis.fetch;
}
