#!/usr/bin/env python3
"""零依赖静态文件 + 本地 C++ 编译判题服务器（Python 3 标准库）。

用法：python3 tools/serve.py [端口]   默认 8931，仅监听 127.0.0.1。
- 静态文件：服务项目根目录
- GET  /api/cpp/status  检测本机 g++ / clang++ 是否可用
- POST /api/cpp/run     本地单次编译 C++ 并依次运行多组 stdin（供判题加速）
"""

import json
import os
import shutil
import subprocess
import sys
import tempfile
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '..'))
IS_WIN = os.name == 'nt'
MAX_BODY_BYTES = 256 * 1024
COMPILE_TIMEOUT_SEC = 15
RUN_TIMEOUT_SEC = 5
MAX_OUTPUT_BYTES = 1024 * 1024
MAX_INPUTS = 100


def detect_cpp_compiler():
    for cmd in ('g++', 'clang++'):
        if shutil.which(cmd) is None:
            continue
        try:
            r = subprocess.run(
                [cmd, '--version'],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                timeout=3,
            )
            if r.returncode == 0:
                return cmd
        except Exception:
            pass
    return None


CPP_COMPILER = detect_cpp_compiler()


def decode_text(data):
    if data is None:
        return ''
    if isinstance(data, str):
        return data[:MAX_OUTPUT_BYTES]
    return data[:MAX_OUTPUT_BYTES].decode('utf-8', errors='replace')


def run_cpp_local(source, inputs):
    if not CPP_COMPILER:
        return {'unavailable': True, 'compileError': '本机未检测到 C++ 编译器（g++ / clang++）'}

    tmp_dir = tempfile.mkdtemp(prefix='hot100-cpp-')
    src_path = os.path.join(tmp_dir, 'solution.cpp')
    bin_path = os.path.join(tmp_dir, 'solution.exe' if IS_WIN else 'solution')
    creationflags = getattr(subprocess, 'CREATE_NO_WINDOW', 0) if IS_WIN else 0

    try:
        with open(src_path, 'w', encoding='utf-8') as f:
            f.write(source)

        try:
            comp = subprocess.run(
                [CPP_COMPILER, '-std=c++17', '-O1', src_path, '-o', bin_path],
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                timeout=COMPILE_TIMEOUT_SEC,
                creationflags=creationflags,
            )
        except subprocess.TimeoutExpired:
            return {'compileError': '本地编译超时（超过 15 秒）'}

        if comp.returncode != 0:
            err_msg = (decode_text(comp.stderr) or decode_text(comp.stdout) or '编译失败').strip()
            return {'compileError': err_msg}

        runs = []
        for item in inputs:
            stdin_bytes = str(item if item is not None else '').encode('utf-8')
            try:
                proc = subprocess.run(
                    [bin_path],
                    input=stdin_bytes,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE,
                    timeout=RUN_TIMEOUT_SEC,
                    creationflags=creationflags,
                )
            except subprocess.TimeoutExpired as exc:
                runs.append({
                    'timeout': True,
                    'stdout': decode_text(exc.stdout),
                    'stderr': decode_text(exc.stderr),
                })
                continue

            stdout = decode_text(proc.stdout)
            stderr = decode_text(proc.stderr)
            if proc.returncode != 0:
                detail = f'信号 {-proc.returncode}' if proc.returncode < 0 else f'退出码 {proc.returncode}'
                tail = f'：{stderr[-500:]}' if stderr else ''
                runs.append({
                    'runtimeError': f'运行时错误（{detail}）{tail}',
                    'stdout': stdout,
                    'stderr': stderr,
                })
            else:
                runs.append({'ok': True, 'stdout': stdout, 'stderr': stderr})

        return {'runs': runs}
    finally:
        shutil.rmtree(tmp_dir, ignore_errors=True)


class Hot100Handler(SimpleHTTPRequestHandler):
    extensions_map = {
        **SimpleHTTPRequestHandler.extensions_map,
        '.js': 'text/javascript; charset=utf-8',
        '.mjs': 'text/javascript; charset=utf-8',
        '.wasm': 'application/wasm',
        '.svg': 'image/svg+xml',
        '.woff2': 'font/woff2',
    }

    def end_headers(self):
        if not self.path.startswith('/api/'):
            # 项目自身脚本/样式禁缓存，避免更新后 ES Module 新旧混用；vendor 大文件保留 no-cache
            cache_val = 'no-cache' if self.path.startswith('/vendor/') else 'no-store'
            self.send_header('Cache-Control', cache_val)
        super().end_headers()

    def _send_json(self, status, data):
        payload = json.dumps(data, ensure_ascii=False).encode('utf-8')
        self.send_response(status)
        self.send_header('Content-Type', 'application/json; charset=utf-8')
        self.send_header('Cache-Control', 'no-store')
        self.send_header('Content-Length', str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def _is_local_origin(self):
        origin = self.headers.get('Origin')
        if not origin:
            return True
        try:
            u = urlparse(origin)
            return u.scheme == 'http' and u.hostname in ('127.0.0.1', 'localhost')
        except Exception:
            return False

    def do_GET(self):
        if urlparse(self.path).path == '/api/cpp/status':
            self._send_json(200, {'available': bool(CPP_COMPILER), 'compiler': CPP_COMPILER})
            return
        super().do_GET()

    def do_POST(self):
        if urlparse(self.path).path != '/api/cpp/run':
            self.send_error(404, 'Not Found')
            return
        if not self._is_local_origin():
            self._send_json(403, {'compileError': '拒绝非本地来源的请求'})
            return
        try:
            length = int(self.headers.get('Content-Length', '0'))
        except ValueError:
            self._send_json(400, {'compileError': '无效的 Content-Length'})
            return
        if length <= 0 or length > MAX_BODY_BYTES:
            self._send_json(400, {'compileError': '请求体为空或过大'})
            return
        raw = self.rfile.read(length)
        try:
            body = json.loads(raw.decode('utf-8'))
        except Exception:
            self._send_json(400, {'compileError': '无效的 JSON 请求'})
            return

        source = body.get('source') if isinstance(body, dict) else None
        inputs = body.get('inputs', ['']) if isinstance(body, dict) else None
        if not isinstance(source, str) or not source:
            self._send_json(400, {'compileError': '源码不能为空'})
            return
        if not isinstance(inputs, list) or len(inputs) == 0 or len(inputs) > MAX_INPUTS:
            self._send_json(400, {'compileError': f'测试用例数量须在 1–{MAX_INPUTS} 之间'})
            return

        result = run_cpp_local(source, inputs)
        self._send_json(503 if result.get('unavailable') else 200, result)


def main():
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8931
    handler = partial(Hot100Handler, directory=ROOT)
    server = ThreadingHTTPServer(('127.0.0.1', port), handler)
    cpp_note = (
        f'本地 C++ 判题已就绪（{CPP_COMPILER}）'
        if CPP_COMPILER
        else '未检测到本地 g++/clang++，C++ 判题将自动使用远程编译'
    )
    print(f'Hot 100 刷题已启动：http://127.0.0.1:{port}', flush=True)
    print(cpp_note, flush=True)
    print('按 Ctrl+C 停止', flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == '__main__':
    main()
