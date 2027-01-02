#!/usr/bin/env python3
"""After npm run build: python3 scripts/tui-fleet-smoke.py (POSIX, pexpect, cc).

Two isolated CLI logins, an actual Ink session and a detached daemon against a
loopback Relay. Only the model is mocked. No pre-existing account or LAN Mesh.
"""
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import socket
import subprocess
import tempfile
import time
from contextlib import ExitStack

import pexpect

ROOT = Path(__file__).resolve().parents[1]
CLI = str(ROOT / "dist/cli.js")
RELAY = """
import { LubanRelayServer } from './dist/web/relay.js';
import { RelayAccountStore } from './dist/web/accounts.js';
import { readFileSync } from 'node:fs';
const accounts = new RelayAccountStore(process.env.HOME + '/accounts.json');
const server = new LubanRelayServer({ accounts });
const url = await server.start();
await accounts.register('smoke@example.org', readFileSync(0, 'utf8'));
console.log(url);
"""


def smoke(stack, scratch):
    base = {k: v for k, v in os.environ.items() if k in ('PATH', 'LANG', 'LC_ALL', 'TZ')}
    base.update(TERM='xterm-256color', LUBAN_NO_DAEMON='1', LUBAN_UPDATES='off',
                LUBAN_CREDENTIAL_STORE='file', LUBAN_USAGE_STATS='off', HOME=str(scratch))
    relay = stack.enter_context(subprocess.Popen(
        ['node', '--input-type=module', '-e', RELAY], cwd=ROOT, env=base,
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True))
    stack.callback(relay.terminate)
    password = secrets.token_hex(18)
    relay.stdin.write(password)
    relay.stdin.close()
    url = relay.stdout.readline().strip()
    assert url.startswith('http://127.0.0.1:')
    with socket.socket() as sock:
        sock.bind(('127.0.0.1', 0))
        port = sock.getsockname()[1]
    model = stack.enter_context(subprocess.Popen(
        ['node', 'scripts/mock-model.mjs', str(port)], cwd=ROOT,
        env=dict(base, MOCK_FLEET='构建机'), stdout=subprocess.PIPE, text=True))
    stack.callback(model.terminate)
    assert 'mock model on' in model.stdout.readline()
    api = f'http://127.0.0.1:{port}/v1'

    def env(label):
        return dict(base, HOME=str(scratch / label), LUBAN_HOME=str(scratch / label / 'config'),
                    LUBAN_DAEMON_PORT='0', LUBAN_TRUST_MODEL_URL=api)

    def work(label):
        return scratch / label / 'work'

    for label in ('A', 'B'):
        home = scratch / label / 'config'
        home.mkdir(parents=True)
        work(label).mkdir()
        settings = {
            'mesh': {'enabled': False}, 'permissions': {'mode': 'allow'},
            'model': {'base_url': api, 'active': 'mock/mock-model', 'model': 'mock-model', 'api_key': 'local-fixture'},
            'providers': {'mock': {'options': {'baseURL': api, 'apiKey': 'local-fixture'},
                                   'models': {'mock-model': {'name': 'Mock Model'}}}},
        }
        (home / 'config.json').write_text(json.dumps(settings))
        subprocess.run(['node', CLI, 'login', 'relay', url, '--email', 'smoke@example.org',
                        '--password-stdin', '--yes'], cwd=work(label), env=env(label), input=password,
                       text=True, stdout=subprocess.DEVNULL, timeout=15, check=True)
    print('Two isolated logins OK')

    def spawn(label, *args):
        child = pexpect.spawn('node', [CLI, *args], encoding='utf-8', codec_errors='replace', timeout=15,
                              cwd=str(work(label)), env=env(label), dimensions=(43, 165))
        stack.callback(child.close, force=True)
        return child

    def expect(child, pattern):
        # Never dump the raw terminal buffers: the receiver displayed a pairing key.
        try:
            child.expect(pattern)
        except (pexpect.TIMEOUT, pexpect.EOF):
            safe = re.sub(r'\x1b\[[0-9;?]*[A-Za-z]', '', child.before)
            safe = re.sub(r'[a-zA-Z0-9_-]{43,}', '[redacted]', safe)
            safe = re.sub(r'[ \t│─]+', ' ', safe)
            raise AssertionError(f'Missing {pattern}: {safe[-1600:]}') from None
        return child.match

    def enter(child, text):
        child.send(text)
        # Drain the PTY until Ink shows the line; otherwise the CR may be read
        # as part of the same multiline paste when the output buffer fills up.
        expect(child, re.escape(text))
        time.sleep(.5)
        child.send('\r')

    (work('A') / 'main.c').write_text('int main(void){return 0;}\n')
    (work('A') / 'notes.md').write_text('demo\n')
    command = ['fleet', 'receive', '--from', '笔记本', '--command', 'cc main.c -o hello', '--artifact', 'hello']
    b = spawn('B', *command)
    expect(b, '首次配对密钥')
    key = expect(b, r'([a-zA-Z0-9_-]{43})\r?\n').group(1)
    a = spawn('A', 'fleet', 'pair', '构建机')
    expect(a, '不回显')
    a.send(key + '\r')
    fingerprint = expect(a, r'设备指纹 ([A-F0-9]{12})，').group(1)
    assert key not in a.before
    expect(b, '指纹也是 ' + fingerprint)
    expect(b, r'\[y/N\]')
    b.send('y\r')
    expect(a, '已保存「构建机」')
    expect(a, pexpect.EOF)
    b.sendcontrol('c')
    expect(b, pexpect.EOF)
    print('Pair, verify fingerprint, persist and close OK')

    b = spawn('B', *command, '--allow-next')
    expect(b, r'\[y/N\]')
    b.send('y\r')
    expect(b, '已配对')
    tui = spawn('A', '-y')
    expect(tui, 'Message luban')
    enter(tui, '/peers relay')
    expect(tui, '预设命令')
    assert '构建机' in tui.before
    print('Reopen and discover through /peers relay OK')
    enter(tui, '把当前项目发到构建机，编译并取回产物。')
    expect(tui, '仅本次加密发送到')
    expect(tui, '允许一次')
    assert '构建机' in tui.before
    assert not list(work('B').glob('fleet-in-*'))
    tui.send('y')
    # Keep draining the sender's Ink frames while it uploads. Blocking on the
    # quiet receiver first can stall the sender in a synchronous PTY write.
    expect(tui, 'Fleet receipt')
    expect(b, '已使用一次预授权')
    expect(b, '构建退出码：0')
    files = list(work('A').glob('fleet-out-*/hello'))
    assert len(files) == 1
    returned = files[0].read_bytes()
    assert returned and returned == next(work('B').glob('fleet-in-*/hello')).read_bytes()
    expect(tui, hashlib.sha256(returned).hexdigest()[:12])
    print('Local approval even with -y, cc build, verified artifact and model receipt OK')

    (work('A') / 'notes.md').write_text('second\n')
    a = spawn('A', 'fleet', 'send', '构建机', '--build')
    expect(a, r'\[y/N\]')
    a.send('y\r')
    expect(b, '接收到新目录')
    b.send('y\r')
    expect(b, '仅本次执行')
    b.send('y\r')
    expect(a, '新增传输 7 字节')
    expect(a, 'SHA-256')
    expect(a, pexpect.EOF)
    assert len(list(work('A').glob('fleet-out-*/hello'))) == 2
    b.sendcontrol('c')
    expect(b, pexpect.EOF)
    print('Only 7 new bytes, fresh approvals, prior copies kept OK')

    def cli(label, *args, check=True):
        return subprocess.run(['node', CLI, *args], cwd=work(label), env=env(label),
                              stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=30, check=check)

    def wait_for(label, args, pattern):
        deadline = time.monotonic() + 12
        while time.monotonic() < deadline:
            if pattern in cli(label, *args).stdout:
                return
            time.sleep(.2)
        raise AssertionError('Timed out waiting for ' + pattern)

    # No sends, background consent or local revocation via redirected input.
    args = ['fleet', 'receive', '--from', '笔记本', '--background']
    assert cli('B', *args, check=False).returncode != 0
    for extra, message in [(['--allow-next'], '不能与'), (['--artifact', 'hello'], '不能单独使用')]:
        invalid = spawn('B', *args, *extra)
        expect(invalid, message)
        expect(invalid, pexpect.EOF)
    rejected = spawn('B', *command, '--background')
    expect(rejected, r'\[y/N\]')
    rejected.send('y\r')
    expect(rejected, '确认长期自动执行')
    rejected.send('y\r')
    expect(rejected, '已取消')
    expect(rejected, pexpect.EOF)
    assert '未启用' in cli('B', 'fleet', 'status').stdout
    state = scratch / 'B/config/daemon/state.json'
    assert not state.exists()
    stack.callback(cli, 'B', 'daemon', 'stop', check=False)
    b = spawn('B', *args)
    expect(b, r'\[y/N\]')
    b.send('y\r')
    expect(b, '已保存')
    expect(b, pexpect.EOF)
    wait_for('B', ['fleet', 'status'], '状态：在线')
    pid = json.loads(state.read_text())['pid']
    assert '已授权后台接收' in cli('B', 'fleet', 'list').stdout
    assert 'Fleet 后台接收：在线' in cli('B', 'daemon', 'status').stdout
    expect(spawn('B', 'fleet', 'receive'), '后台接收已启用')
    expect(spawn('A', 'fleet', 'send', '构建机', '--build'), '只接收文件')
    a = spawn('A', 'fleet', 'send', '构建机', 'notes.md')
    expect(a, r'\[y/N\]')
    a.send('y\r')
    expect(a, '已完成')
    expect(a, pexpect.EOF)
    assert len(list(work('B').glob('fleet-in-*/notes.md'))) == 3
    assert len(list(work('B').glob('fleet-in-*/hello'))) == 2
    assert cli('B', 'fleet', 'stop', check=False).returncode != 0
    expect(spawn('B', 'fleet', 'stop'), '已关闭')
    wait_for('A', ['fleet', 'list'], '构建机 · 离线')
    assert '未启用' in cli('B', 'fleet', 'status').stdout
    print('Separate consent, detached files-only receiver, refusal, local stop and pairing retained OK')

    b = spawn('B', *command, '--background')
    expect(b, r'\[y/N\]')
    b.send('y\r')
    expect(b, '授权 笔记本')
    b.send('授权 笔记本\r')
    expect(b, '已保存')
    expect(b, pexpect.EOF)
    wait_for('A', ['fleet', 'list'], '预设命令 + 产物回传')
    assert json.loads(state.read_text())['pid'] == pid
    cli('B', 'daemon', 'stop')
    assert '常驻服务未运行' in cli('B', 'fleet', 'status').stdout
    cli('B', 'daemon', 'start', '--port', '0')
    wait_for('B', ['fleet', 'status'], '状态：在线')
    assert json.loads(state.read_text())['pid'] != pid
    for changed in [False, True]:
        if changed:
            (work('A') / 'notes.md').write_text('third\n')
        previous_out = set(work('A').glob('fleet-out-*/hello'))
        previous_in = set(work('B').glob('fleet-in-*/hello'))
        a = spawn('A', 'fleet', 'send', '构建机', '--build')
        expect(a, r'\[y/N\]')
        a.send('y\r')
        expect(a, '新增传输 6 字节' if changed else '构建成功')
        product, = set(work('B').glob('fleet-in-*/hello')) - previous_in
        output, = set(work('A').glob('fleet-out-*/hello')) - previous_out
        assert output.read_bytes() == product.read_bytes()
        expect(a, hashlib.sha256(product.read_bytes()).hexdigest())
        expect(a, pexpect.EOF)
    assert len(list(work('A').glob('fleet-out-*/hello'))) == 4
    assert len(list(work('B').glob('fleet-in-*/hello'))) == 4
    private = state.read_text() + (state.parent / 'daemon.log').read_text()
    assert 'Fleet: 构建完成' in private
    assert all(item not in private for item in [key, 'cc main.c', '笔记本', 'notes.md'])
    expect(spawn('B', 'fleet', 'forget', '笔记本'), '已删除本机')
    wait_for('A', ['fleet', 'list'], '构建机 · 离线')
    assert '未启用' in cli('B', 'fleet', 'status').stdout
    assert '常驻服务：运行中' in cli('B', 'daemon', 'status').stdout
    print('Reused daemon, restart, two unattended cc builds, incremental artifact return and live revoke OK')


if __name__ == '__main__':
    with tempfile.TemporaryDirectory(prefix='luban-fleet-pty-') as tmp, ExitStack() as resources:
        smoke(resources, Path(tmp).resolve())
