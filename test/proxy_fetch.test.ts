import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import * as http from 'node:http';
import * as https from 'node:https';
import * as net from 'node:net';
import {
  createProxyAwareFetch,
  encodeIpv6Bytes,
  isNoProxyMatch,
  redactProxyUrl,
  resolveProxyForUrl,
  validateProxyUrl,
} from '../src/app/proxy_fetch';

interface RecordedSocks5Connect {
  readonly atyp: number;
  readonly host: string;
  readonly port: number;
  readonly auth?: { readonly username: string; readonly password: string };
}

interface MockSocks5Options {
  readonly requireAuth?: { readonly username: string; readonly password: string };
  readonly failConnectRep?: number;
  readonly routeTarget?: (host: string, port: number) => { readonly host: string; readonly port: number } | null;
}

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) {
      await fn();
    }
  }
});

function listenServer(
  server: net.Server | http.Server | https.Server,
): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      const addr = server.address() as net.AddressInfo;
      resolve(addr.port);
    });
  });
}

function closeNetServer(server: net.Server): Promise<void> {
  return new Promise<void>(resolve => {
    server.close(() => resolve());
  });
}

function closeHttpServer(server: http.Server | https.Server): Promise<void> {
  return new Promise<void>(resolve => {
    server.closeAllConnections();
    server.close(() => resolve());
  });
}

function createSelfSignedCert(san: string): { key: string; cert: string } {
  const key = execFileSync('openssl', ['genrsa', '2048'], {
    stdio: ['ignore', 'pipe', 'ignore'],
  }).toString('utf8');
  const cert = execFileSync(
    'openssl',
    [
      'req',
      '-new',
      '-x509',
      '-key',
      '/dev/stdin',
      '-days',
      '1',
      '-subj',
      '/CN=github.test',
      '-addext',
      `subjectAltName=${san}`,
    ],
    {
      input: key,
      stdio: ['pipe', 'pipe', 'ignore'],
    },
  ).toString('utf8');
  return { key, cert };
}

class SocketCollector {
  private buf: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  private waiter: { need: number; resolve: (b: Buffer) => void; reject: (e: Error) => void } | null = null;
  private deadError: Error | null = null;

  constructor(private readonly socket: net.Socket) {
    socket.on('data', this.onData);
    socket.on('error', this.onError);
    socket.on('close', this.onClose);
  }

  private readonly onData = (chunk: Buffer | string): void => {
    const b = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
    this.buf = this.buf.length === 0 ? b : Buffer.concat([this.buf, b]);
    if (this.waiter && this.buf.length >= this.waiter.need) {
      const { need, resolve } = this.waiter;
      this.waiter = null;
      const out = this.buf.subarray(0, need);
      this.buf = this.buf.subarray(need);
      resolve(out);
    }
  };

  private readonly onError = (err: Error): void => {
    this.deadError = err;
    if (this.waiter) {
      const { reject } = this.waiter;
      this.waiter = null;
      reject(err);
    }
  };

  private readonly onClose = (): void => {
    this.deadError = new Error('closed');
    if (this.waiter) {
      const { reject } = this.waiter;
      this.waiter = null;
      reject(this.deadError);
    }
  };

  readExact(need: number): Promise<Buffer> {
    if (this.buf.length >= need) {
      const out = this.buf.subarray(0, need);
      this.buf = this.buf.subarray(need);
      return Promise.resolve(out);
    }
    if (this.deadError) return Promise.reject(this.deadError);
    return new Promise((resolve, reject) => {
      this.waiter = { need, resolve, reject };
    });
  }

  detach(): Buffer {
    this.socket.off('data', this.onData);
    this.socket.off('error', this.onError);
    this.socket.off('close', this.onClose);
    const rest = this.buf;
    this.buf = Buffer.alloc(0);
    return rest;
  }
}

async function startMockSocks5Server(options: MockSocks5Options = {}) {
  const recorded: RecordedSocks5Connect[] = [];
  const activeSockets = new Set<net.Socket>();

  const server = net.createServer(async client => {
    activeSockets.add(client);
    client.once('close', () => activeSockets.delete(client));

    const reader = new SocketCollector(client);
    try {
      const head = await reader.readExact(2);
      if (head[0] !== 0x05) {
        client.destroy();
        return;
      }
      const methods = await reader.readExact(head[1]!);

      let recordedAuth: { username: string; password: string } | undefined;
      if (options.requireAuth) {
        if (!methods.includes(0x02)) {
          client.write(Buffer.from([0x05, 0xff]));
          client.destroy();
          return;
        }
        client.write(Buffer.from([0x05, 0x02]));
        const authHead = await reader.readExact(2);
        const userBytes = await reader.readExact(authHead[1]!);
        const plenBuf = await reader.readExact(1);
        const passBytes = await reader.readExact(plenBuf[0]!);
        const username = userBytes.toString('utf8');
        const password = passBytes.toString('utf8');
        recordedAuth = { username, password };

        if (
          username !== options.requireAuth.username ||
          password !== options.requireAuth.password
        ) {
          client.write(Buffer.from([0x01, 0x01]));
          client.destroy();
          return;
        }
        client.write(Buffer.from([0x01, 0x00]));
      } else {
        if (!methods.includes(0x00)) {
          client.write(Buffer.from([0x05, 0xff]));
          client.destroy();
          return;
        }
        client.write(Buffer.from([0x05, 0x00]));
      }

      const reqHead = await reader.readExact(4);
      const atyp = reqHead[3]!;
      let targetHost = '';
      if (atyp === 0x01) {
        const ipBuf = await reader.readExact(4);
        targetHost = `${ipBuf[0]}.${ipBuf[1]}.${ipBuf[2]}.${ipBuf[3]}`;
      } else if (atyp === 0x03) {
        const lenBuf = await reader.readExact(1);
        const domainBuf = await reader.readExact(lenBuf[0]!);
        targetHost = domainBuf.toString('utf8');
      } else if (atyp === 0x04) {
        const ip6Buf = await reader.readExact(16);
        const groups: string[] = [];
        for (let i = 0; i < 8; i++) {
          groups.push(ip6Buf.readUInt16BE(i * 2).toString(16));
        }
        targetHost = groups.join(':');
      } else {
        client.write(Buffer.from([0x05, 0x08, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
        client.destroy();
        return;
      }

      const portBuf = await reader.readExact(2);
      const targetPort = portBuf.readUInt16BE(0);
      recorded.push({
        atyp,
        host: targetHost,
        port: targetPort,
        ...(recordedAuth ? { auth: recordedAuth } : {}),
      });

      if (options.failConnectRep !== undefined) {
        client.write(Buffer.from([0x05, options.failConnectRep, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
        client.destroy();
        return;
      }

      const routed = options.routeTarget?.(targetHost, targetPort) ?? {
        host: targetHost,
        port: targetPort,
      };
      const upstream = net.createConnection({ host: routed.host, port: routed.port });
      activeSockets.add(upstream);
      upstream.once('close', () => activeSockets.delete(upstream));

      upstream.once('error', () => {
        if (!client.destroyed) {
          client.write(Buffer.from([0x05, 0x05, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
          client.destroy();
        }
      });

      upstream.once('connect', () => {
        const buffered = reader.detach();
        client.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]));
        if (buffered.length > 0) {
          upstream.write(buffered);
        }
        client.pipe(upstream);
        upstream.pipe(client);
      });
    } catch {
      client.destroy();
    }
  });

  const port = await listenServer(server);
  cleanups.push(async () => {
    for (const sock of activeSockets) {
      sock.destroy();
    }
    await closeNetServer(server);
  });

  return {
    port,
    recorded,
  };
}

describe('proxy_fetch — URL validation, NO_PROXY matching, IPv6 encoding & precedence', () => {
  test('isNoProxyMatch handles wildcard, domains, ports, and IPv6 literals', () => {
    expect(isNoProxyMatch(new URL('https://api.github.com/releases'), '*')).toBe(true);
    expect(isNoProxyMatch(new URL('https://api.github.com/releases'), 'github.com')).toBe(true);
    expect(isNoProxyMatch(new URL('https://api.github.com/releases'), '.github.com')).toBe(true);
    expect(isNoProxyMatch(new URL('https://github.com/releases'), '.github.com')).toBe(true);
    expect(isNoProxyMatch(new URL('https://evilgithub.com/releases'), 'github.com')).toBe(false);
    expect(isNoProxyMatch(new URL('https://api.github.com:443/x'), 'api.github.com:443')).toBe(true);
    expect(isNoProxyMatch(new URL('https://api.github.com:8443/x'), 'api.github.com:443')).toBe(false);
    expect(isNoProxyMatch(new URL('http://[::1]:8080/test'), '[::1]:8080')).toBe(true);
    expect(isNoProxyMatch(new URL('http://[::1]:8080/test'), '0:0:0:0:0:0:0:1')).toBe(true);
  });

  test('resolveProxyForUrl applies explicit proxy, NO_PROXY, scheme vars, and ALL_PROXY precedence', () => {
    const githubApi = new URL('https://api.github.com/repos/a/b');
    const plainHttp = new URL('http://example.com/file');

    expect(
      resolveProxyForUrl(
        githubApi,
        {
          HTTPS_PROXY: 'http://env-https:8080',
          NO_PROXY: '*',
        },
        'socks5h://127.0.0.1:1080',
      ),
    ).toBe('socks5h://127.0.0.1:1080');

    expect(
      resolveProxyForUrl(githubApi, {
        HTTPS_PROXY: 'https://upper:8443',
        https_proxy: 'https://lower:8443',
        ALL_PROXY: 'socks5h://all:1080',
      }),
    ).toBe('https://upper:8443');

    expect(
      resolveProxyForUrl(githubApi, {
        HTTP_PROXY: 'http://only-http:8080',
        ALL_PROXY: 'socks5h://127.0.0.1:1080',
      }),
    ).toBe('socks5h://127.0.0.1:1080');

    expect(
      resolveProxyForUrl(plainHttp, {
        http_proxy: 'http://lower-http:8080',
        all_proxy: 'socks5://127.0.0.1:1080',
      }),
    ).toBe('http://lower-http:8080');

    expect(
      resolveProxyForUrl(githubApi, {
        HTTPS_PROXY: 'socks5://127.0.0.1:1080',
        NO_PROXY: 'localhost,.github.com',
      }),
    ).toBeNull();
  });

  test('validateProxyUrl, redactProxyUrl, and encodeIpv6Bytes validate inputs strictly', () => {
    expect(validateProxyUrl('socks5h://127.0.0.1:1080').hostname).toBe('127.0.0.1');
    expect(() => validateProxyUrl('')).toThrow();
    expect(() => validateProxyUrl('ftp://127.0.0.1:21')).toThrow(/Unsupported proxy protocol/);
    expect(() => validateProxyUrl('socks5://:1080')).toThrow();
    expect(() =>
      validateProxyUrl(`socks5://${'u'.repeat(256)}:pass@127.0.0.1:1080`),
    ).toThrow(/255/);

    const redacted = redactProxyUrl('socks5h://alice:s3cr3tPass@127.0.0.1:1080');
    expect(redacted).not.toContain('s3cr3tPass');
    expect(redacted).not.toContain('alice');
    expect(redacted).toContain('127.0.0.1:1080');

    const loopback = encodeIpv6Bytes('::1');
    expect(loopback.toString('hex')).toBe('00000000000000000000000000000001');
    const mapped = encodeIpv6Bytes('::ffff:127.0.0.1');
    expect(mapped.toString('hex')).toBe('00000000000000000000ffff7f000001');
  });
});

describe('proxy_fetch — SOCKS5 tunnel, auth, TLS, redirects & NO_PROXY execution', () => {
  test('tunnels HTTP over no-auth SOCKS5, follows redirects, preserves/strips Authorization, and sets res.url', async () => {
    let secondAuth: string | undefined;
    const targetB = http.createServer((req, res) => {
      secondAuth = req.headers.authorization;
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end(`final:${req.url}`);
    });
    const portB = await listenServer(targetB);
    cleanups.push(() => closeHttpServer(targetB));

    let sameOriginAuth: string | undefined;
    const targetA = http.createServer((req, res) => {
      if (req.url === '/start') {
        res.writeHead(302, { Location: '/same-origin' });
        res.end();
        return;
      }
      if (req.url === '/same-origin') {
        sameOriginAuth = req.headers.authorization;
        res.writeHead(302, { Location: `http://cdn.test:${portB}/asset.bin` });
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    });
    const portA = await listenServer(targetA);
    cleanups.push(() => closeHttpServer(targetA));

    const socks = await startMockSocks5Server({
      routeTarget: (host, port) => {
        if (host === 'origin.test' && port === portA) return { host: '127.0.0.1', port: portA };
        if (host === 'cdn.test' && port === portB) return { host: '127.0.0.1', port: portB };
        return null;
      },
    });

    const proxyFetch = createProxyAwareFetch({
      env: { ALL_PROXY: `socks5h://127.0.0.1:${socks.port}` },
    });

    const res = await proxyFetch(`http://origin.test:${portA}/start`, {
      headers: { Authorization: 'Bearer secret-token' },
    });

    expect(res.status).toBe(200);
    expect(await res.text()).toBe('final:/asset.bin');
    expect(res.url).toBe(`http://cdn.test:${portB}/asset.bin`);
    expect(sameOriginAuth).toBe('Bearer secret-token');
    expect(secondAuth).toBeUndefined();
    expect(socks.recorded.map(r => r.host)).toEqual(['origin.test', 'origin.test', 'cdn.test']);
    expect(socks.recorded.every(r => r.atyp === 0x03)).toBe(true);
  });

  test('supports RFC 1929 username/password auth and redacts credentials on auth failure', async () => {
    const httpSrv = http.createServer((_req, res) => {
      res.writeHead(200);
      res.end('authed-ok');
    });
    const httpPort = await listenServer(httpSrv);
    cleanups.push(() => closeHttpServer(httpSrv));

    const socks = await startMockSocks5Server({
      requireAuth: { username: 'user@1', password: 'p:ss/word' },
      routeTarget: () => ({ host: '127.0.0.1', port: httpPort }),
    });

    const okFetch = createProxyAwareFetch({
      proxy: `socks5://user%401:p%3Ass%2Fword@127.0.0.1:${socks.port}`,
    });
    const okRes = await okFetch(`http://service.test:${httpPort}/ok`);
    expect(okRes.status).toBe(200);
    expect(await okRes.text()).toBe('authed-ok');
    expect(socks.recorded[0]?.auth).toEqual({
      username: 'user@1',
      password: 'p:ss/word',
    });

    const badFetch = createProxyAwareFetch({
      proxy: `socks5://user%401:wrongSecretPass@127.0.0.1:${socks.port}`,
    });
    let thrown: Error | undefined;
    try {
      await badFetch(`http://service.test:${httpPort}/fail`);
    } catch (err) {
      thrown = err as Error;
    }
    expect(thrown).toBeDefined();
    expect(thrown!.message).toContain('authentication failed');
    expect(thrown!.message).not.toContain('wrongSecretPass');
    expect(thrown!.message).not.toContain('user@1');
  });

  test('surfaces descriptive error when SOCKS5 server refuses target connection', async () => {
    const socks = await startMockSocks5Server({ failConnectRep: 0x05 });
    const proxyFetch = createProxyAwareFetch({
      proxy: `socks5h://127.0.0.1:${socks.port}`,
    });

    await expect(proxyFetch('http://blocked.test/resource')).rejects.toThrow(
      /connection refused \(rep=0x05\)/,
    );
  });

  test('upgrades SOCKS5h tunnel to TLS and enforces certificate verification', async () => {
    const { key, cert } = createSelfSignedCert('DNS:github.test');
    const httpsSrv = https.createServer({ key, cert }, (req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, path: req.url, host: req.headers.host }));
    });
    const httpsPort = await listenServer(httpsSrv);
    cleanups.push(() => closeHttpServer(httpsSrv));

    const socks = await startMockSocks5Server({
      routeTarget: (host, port) => {
        if (host === 'github.test' && port === 443) {
          return { host: '127.0.0.1', port: httpsPort };
        }
        return null;
      },
    });

    const trustedFetch = createProxyAwareFetch({
      env: { HTTPS_PROXY: `socks5h://127.0.0.1:${socks.port}` },
      tlsOptions: { ca: cert },
    });
    const okRes = await trustedFetch('https://github.test/releases/latest');
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({
      ok: true,
      path: '/releases/latest',
      host: 'github.test',
    });

    const strictFetch = createProxyAwareFetch({
      env: { HTTPS_PROXY: `socks5h://127.0.0.1:${socks.port}` },
    });
    await expect(strictFetch('https://github.test/releases/latest')).rejects.toThrow();
  });

  test('bypasses process.env socks5 proxy via NO_PROXY without triggering UnsupportedProxyProtocol', async () => {
    const srv = http.createServer((req, res) => {
      res.writeHead(200);
      res.end(`direct:${req.url}`);
    });
    const port = await listenServer(srv);
    cleanups.push(() => closeHttpServer(srv));

    const prevHttpProxy = process.env['HTTP_PROXY'];
    process.env['HTTP_PROXY'] = 'socks5://127.0.0.1:1';
    try {
      const proxyFetch = createProxyAwareFetch({
        env: {
          HTTP_PROXY: 'socks5://127.0.0.1:1',
          NO_PROXY: '127.0.0.1,localhost',
        },
      });
      const res = await proxyFetch(`http://127.0.0.1:${port}/bypass-ok`);
      expect(res.status).toBe(200);
      expect(await res.text()).toBe('direct:/bypass-ok');
    } finally {
      if (prevHttpProxy === undefined) {
        delete process.env['HTTP_PROXY'];
      } else {
        process.env['HTTP_PROXY'] = prevHttpProxy;
      }
    }
  });

  test('routes ALL_PROXY=http://... through HTTP proxy using Bun proxy option', async () => {
    const proxiedRequests: string[] = [];
    const httpProxySrv = http.createServer((req, res) => {
      proxiedRequests.push(req.url ?? '');
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end(`http-proxy-handled:${req.url}`);
    });
    const proxyPort = await listenServer(httpProxySrv);
    cleanups.push(() => closeHttpServer(httpProxySrv));

    const proxyFetch = createProxyAwareFetch({
      env: { ALL_PROXY: `http://127.0.0.1:${proxyPort}` },
    });
    const res = await proxyFetch('http://example.invalid/asset');
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('http-proxy-handled:http://example.invalid/asset');
    expect(proxiedRequests).toEqual(['http://example.invalid/asset']);
  });
});
