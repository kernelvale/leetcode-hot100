// 零依赖静态文件 + 本地 C++ 编译判题服务器（Node 18+）。
// 用法：node tools/serve.js [端口]   默认 8931，仅监听 127.0.0.1。
// - 静态文件：服务项目根目录
// - GET  /api/cpp/status  检测本机 g++ / clang++ 是否可用
// - POST /api/cpp/run     本地单次编译 C++ 并依次运行多组 stdin（供判题加速）
import http from 'node:http';
import { execFile, spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const port = Number(process.argv[2]) || 8931;
const IS_WIN = process.platform === 'win32';

const MAX_BODY_BYTES = 256 * 1024;
const COMPILE_TIMEOUT_MS = 15000;
const RUN_TIMEOUT_MS = 5000;
const MAX_OUTPUT_BYTES = 1024 * 1024;
const MAX_INPUTS = 100;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.wasm': 'application/wasm',
  '.woff2': 'font/woff2',
};

function detectCppCompiler() {
  for (const cmd of ['g++', 'clang++']) {
    try {
      const r = spawnSync(cmd, ['--version'], { stdio: 'ignore', timeout: 3000 });
      if (r.status === 0) return cmd;
    } catch {
      // 忽略，尝试下一个编译器
    }
  }
  return null;
}

const CPP_COMPILER = detectCppCompiler();

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function isLocalOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    const u = new URL(origin);
    return (u.hostname === '127.0.0.1' || u.hostname === 'localhost') && u.protocol === 'http:';
  } catch {
    return false;
  }
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let bytes = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      bytes += chunk.length;
      if (bytes > MAX_BODY_BYTES) {
        req.destroy();
        reject(new Error('请求体过大'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new Error('无效的 JSON 请求'));
      }
    });
    req.on('error', reject);
  });
}

function execAsync(cmd, args, { stdin = null, timeoutMs, maxBuffer = MAX_OUTPUT_BYTES } = {}) {
  return new Promise((resolve) => {
    const child = execFile(
      cmd,
      args,
      {
        timeout: timeoutMs,
        maxBuffer,
        windowsHide: true,
        encoding: 'utf8',
      },
      (err, stdout, stderr) => {
        if (!err) {
          resolve({ ok: true, stdout: stdout || '', stderr: stderr || '' });
          return;
        }
        if (err.killed || err.signal === 'SIGTERM' || err.code === 'ETIMEDOUT') {
          resolve({ timeout: true, stdout: stdout || '', stderr: stderr || '' });
          return;
        }
        resolve({
          ok: false,
          code: err.code,
          signal: err.signal || null,
          stdout: stdout || '',
          stderr: stderr || err.message || '',
        });
      }
    );
    if (stdin !== null && child.stdin) {
      child.stdin.on('error', () => {});
      child.stdin.end(stdin);
    }
  });
}

async function runCppLocal(source, inputs) {
  if (!CPP_COMPILER) {
    return { unavailable: true, compileError: '本机未检测到 C++ 编译器（g++ / clang++）' };
  }
  const dir = await mkdtemp(join(tmpdir(), 'hot100-cpp-'));
  const srcPath = join(dir, 'solution.cpp');
  const binPath = join(dir, IS_WIN ? 'solution.exe' : 'solution');
  try {
    await writeFile(srcPath, source, 'utf8');
    const comp = await execAsync(
      CPP_COMPILER,
      ['-std=c++17', '-O1', srcPath, '-o', binPath],
      { timeoutMs: COMPILE_TIMEOUT_MS }
    );
    if (comp.timeout) {
      return { compileError: '本地编译超时（超过 15 秒）' };
    }
    if (!comp.ok) {
      return { compileError: (comp.stderr || comp.stdout || '编译失败').trim() };
    }

    const runs = [];
    for (const stdin of inputs) {
      const r = await execAsync(binPath, [], { stdin: String(stdin ?? ''), timeoutMs: RUN_TIMEOUT_MS });
      if (r.timeout) {
        runs.push({ timeout: true, stdout: r.stdout, stderr: r.stderr });
      } else if (!r.ok) {
        const detail = r.signal ? `信号 ${r.signal}` : `退出码 ${r.code ?? '未知'}`;
        const errTail = r.stderr ? `：${r.stderr.slice(-500)}` : '';
        runs.push({ runtimeError: `运行时错误（${detail}）${errTail}`, stdout: r.stdout, stderr: r.stderr });
      } else {
        runs.push({ ok: true, stdout: r.stdout, stderr: r.stderr });
      }
    }
    return { runs };
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

http
  .createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      const pathname = decodeURIComponent(url.pathname);

      if (pathname === '/api/cpp/status' && req.method === 'GET') {
        sendJson(res, 200, { available: Boolean(CPP_COMPILER), compiler: CPP_COMPILER });
        return;
      }

      if (pathname === '/api/cpp/run' && req.method === 'POST') {
        if (!isLocalOrigin(req)) {
          sendJson(res, 403, { compileError: '拒绝非本地来源的请求' });
          return;
        }
        let body;
        try {
          body = await readJsonBody(req);
        } catch (e) {
          sendJson(res, 400, { compileError: e.message });
          return;
        }
        const source = typeof body?.source === 'string' ? body.source : '';
        const inputs = Array.isArray(body?.inputs) ? body.inputs : [''];
        if (!source) {
          sendJson(res, 400, { compileError: '源码不能为空' });
          return;
        }
        if (inputs.length === 0 || inputs.length > MAX_INPUTS) {
          sendJson(res, 400, { compileError: `测试用例数量须在 1–${MAX_INPUTS} 之间` });
          return;
        }
        const result = await runCppLocal(source, inputs);
        sendJson(res, result.unavailable ? 503 : 200, result);
        return;
      }

      let relPath = pathname;
      if (relPath.endsWith('/')) relPath += 'index.html';
      const filePath = normalize(join(root, relPath));
      // 防目录穿越：只允许访问项目根目录内的文件
      if (!filePath.startsWith(root)) {
        res.writeHead(403).end('403 Forbidden');
        return;
      }
      const data = await readFile(filePath);
      res.writeHead(200, {
        'Content-Type': MIME[extname(filePath).toLowerCase()] || 'application/octet-stream',
        'Cache-Control': pathname.startsWith('/vendor/') ? 'no-cache' : 'no-store',
      });
      res.end(data);
    } catch {
      res.writeHead(404).end('404 Not Found');
    }
  })
  .listen(port, '127.0.0.1', () => {
    const cppNote = CPP_COMPILER
      ? `本地 C++ 判题已就绪（${CPP_COMPILER}）`
      : '未检测到本地 g++/clang++，C++ 判题将自动使用远程编译';
    console.log(`Hot 100 刷题已启动：http://127.0.0.1:${port}`);
    console.log(cppNote);
    console.log('按 Ctrl+C 停止');
  });
