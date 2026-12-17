import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 3001);
const HOST = process.env.HOST || '127.0.0.1';
const WORKER_FILE = path.join(__dirname, 'Worker.js');
const ASSET_PREFIX = 'https://gh-proxy-4q1.pages.dev/';

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.ico': 'image/x-icon',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
};

/**
 * 在 VPS 上优先直接读取本地静态页面资源，省去回源 Cloudflare Pages 的额外延迟
 */
function tryServeLocalAsset(urlStr) {
  if (typeof urlStr !== 'string' || !urlStr.startsWith(ASSET_PREFIX)) {
    return null;
  }
  const relPath = decodeURIComponent(urlStr.slice(ASSET_PREFIX.length).split('?')[0]) || 'index.html';
  const safePath = path.resolve(__dirname, relPath === '/' ? 'index.html' : relPath);
  // 防止路径穿越读取仓库外文件
  if (!safePath.startsWith(__dirname + path.sep) && safePath !== __dirname) {
    return new Response('Forbidden', { status: 403 });
  }
  let targetFile = safePath;
  if (fs.existsSync(targetFile) && fs.statSync(targetFile).isDirectory()) {
    targetFile = path.join(targetFile, 'index.html');
  }
  if (!fs.existsSync(targetFile) || !fs.statSync(targetFile).isFile()) {
    return null;
  }
  const ext = path.extname(targetFile).toLowerCase();
  const contentType = MIME_TYPES[ext] || 'application/octet-stream';
  const buf = fs.readFileSync(targetFile);
  return new Response(buf, {
    status: 200,
    headers: {
      'Content-Type': contentType,
      'Cache-Control': 'public, max-age=3600',
    },
  });
}

// 包装原生 fetch：兼容 Node.js 代理时的 Host / body / 自动解压响应头
const nativeFetch = globalThis.fetch;
async function safeFetch(input, init) {
  const urlStr = typeof input === 'string' ? input : input?.url;
  const localRes = tryServeLocalAsset(urlStr);
  if (localRes) return localRes;

  const opts = init ? { ...init } : {};
  if (opts.headers) {
    const h = new Headers(opts.headers);
    h.delete('host');
    h.delete('content-length');
    opts.headers = h;
  }
  const method = (opts.method || 'GET').toUpperCase();
  if (method === 'GET' || method === 'HEAD') {
    delete opts.body;
  } else if (opts.body && !opts.duplex) {
    opts.duplex = 'half';
  }

  const res = await nativeFetch(input, opts);
  const cleanHeaders = new Headers(res.headers);
  cleanHeaders.delete('content-encoding');
  cleanHeaders.delete('content-length');

  return new Response(res.body, {
    status: res.status,
    statusText: res.statusText,
    headers: cleanHeaders,
  });
}

let fetchListener = null;
const sandbox = {
  ...globalThis,
  fetch: safeFetch,
  Headers,
  Request,
  Response,
  URL,
  URLSearchParams,
  console,
  addEventListener(type, listener) {
    if (type === 'fetch') fetchListener = listener;
  },
};

const code = fs.readFileSync(WORKER_FILE, 'utf8');
vm.runInNewContext(code, sandbox, { filename: WORKER_FILE });

if (typeof fetchListener !== 'function') {
  console.error('Worker.js did not register a fetch event listener');
  process.exit(1);
}

const server = http.createServer(async (req, res) => {
  try {
    const proto = req.headers['x-forwarded-proto'] || 'https';
    const host = req.headers.host || `${HOST}:${PORT}`;
    const fullUrl = `${proto}://${host}${req.url}`;

    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) {
      if (v !== undefined) headers.set(k, Array.isArray(v) ? v.join(', ') : v);
    }

    const hasBody = !['GET', 'HEAD'].includes(req.method.toUpperCase());
    const webReq = new Request(fullUrl, {
      method: req.method,
      headers,
      body: hasBody ? Readable.toWeb(req) : undefined,
      ...(hasBody ? { duplex: 'half' } : {}),
    });

    let responsePromise;
    fetchListener({
      request: webReq,
      respondWith(p) {
        responsePromise = p;
      },
      waitUntil() {},
    });

    const webRes = await responsePromise;
    res.statusCode = webRes.status;
    webRes.headers.forEach((val, key) => {
      if (key.toLowerCase() !== 'transfer-encoding') {
        res.setHeader(key, val);
      }
    });

    if (webRes.body) {
      Readable.fromWeb(webRes.body).pipe(res);
    } else {
      res.end();
    }
  } catch (err) {
    console.error('[Gh-Proxy Server Error]', err);
    if (!res.headersSent) {
      res.statusCode = 502;
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.end('Bad Gateway');
    } else {
      res.end();
    }
  }
});

server.listen(PORT, HOST, () => {
  console.log(`Gh-Proxy Server listening on http://${HOST}:${PORT}`);
});
