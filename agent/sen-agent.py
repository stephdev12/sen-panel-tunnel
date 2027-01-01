#!/usr/bin/env python3
"""
sen-agent - keeps this tunnel server in line with the Surfeo master panel.

Every 5 s:   reads the traffic of each open SSH session, so that a short session counts too.
Every 30 s:
  1. counts the traffic so far (before anything is cut or deleted)
  2. GET  <master>/api/node/v1/state   accounts that must exist here
  3. applies them: SSH system users (+ users.db for the limiter), V2Ray (Xray) users
  4. POST <master>/api/node/v1/report  traffic, online sessions, load

Traffic is sent in numbered batches: a batch whose answer got lost is sent again with the
same number, and the master counts it once. Nothing is lost while the master is unreachable.
Only accounts the master asked for are ever touched or deleted ("managed" set), and never
a system or administrator account.
Standard library only.
"""
import grp
import json
import os
import pwd
import re
import signal
import ssl
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request
import uuid

CONF = '/etc/novaxtunnel/agent.conf'
STATE = '/etc/novaxtunnel/agent-state.json'
USERS_DB = '/etc/novaxtunnel/users.db'
BW_DIR = '/etc/novaxtunnel/bandwidth'
XRAY_BIN = '/usr/local/bin/xray'
XRAY_CFG = '/usr/local/etc/xray/config.json'
XRAY_SETTINGS = '/etc/novaxtunnel/xray.conf'
GROUP = 'ffusers'
INTERVAL = 30
SAMPLE = 5            # seconds between two readings of the SSH sessions
VERSION = '1.6.0'
USER_RE = re.compile(r'^[a-zA-Z][a-zA-Z0-9_-]{2,31}$')
TAG_VLESS, TAG_TROJAN = 'vless-ws', 'trojan-ws'
TAG_VMESS, TAG_SS = 'vmess-ws', 'ss-ws'
XRAY_USER_TAGS = (TAG_VLESS, TAG_TROJAN, TAG_VMESS, TAG_SS)
SS_METHOD = 'chacha20-ietf-poly1305'   # same as the panel (lib/surfeo.js) and the Surfeo app


def log(msg):
    print(time.strftime('%Y-%m-%d %H:%M:%S'), msg, flush=True)


def read_vars(path):
    out = {}
    try:
        with open(path) as f:
            for line in f:
                m = re.match(r'^([A-Z_]+)="?([^"\n]*)"?\s*$', line)
                if m:
                    out[m.group(1)] = m.group(2).strip()
    except OSError:
        pass
    return out


def write_atomic(path, text, mode=0o644):
    d = os.path.dirname(path) or '.'
    os.makedirs(d, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=d, prefix='.tmp-')
    with os.fdopen(fd, 'w') as f:
        f.write(text)
    os.chmod(tmp, mode)
    os.replace(tmp, path)


def run(cmd, input_text=None):
    try:
        return subprocess.run(cmd, input=input_text, capture_output=True, text=True, timeout=30)
    except Exception as e:  # noqa: BLE001
        log(f'commande impossible {cmd[0]}: {e}')
        return None


def load_state():
    try:
        with open(STATE) as f:
            s = json.load(f)
    except (OSError, ValueError):
        s = {}
    s.setdefault('managed', {})       # user -> kind (ssh | xray)
    s.setdefault('pw', {})            # user -> secret applied
    s.setdefault('locked', {})        # user -> bool
    s.setdefault('last_usage', {})    # user -> last .usage value seen (ssh)
    s.setdefault('pending', {})       # user -> bytes not yet put in a batch
    s.setdefault('batch', None)       # {id, usage} sent, waiting for the master's answer
    s.setdefault('net', None)
    return s


def save_state(s):
    write_atomic(STATE, json.dumps(s), 0o600)


# ---------------------------------------------------------------- master API
class Master:
    def __init__(self, conf):
        self.url = conf.get('MASTER_URL', '').rstrip('/')
        self.token = conf.get('NODE_TOKEN', '')
        self.ctx = ssl._create_unverified_context() if conf.get('INSECURE') == '1' else None

    def call(self, method, path, body=None):
        data = json.dumps(body).encode() if body is not None else None
        req = urllib.request.Request(self.url + '/api/node/v1' + path, data=data, method=method, headers={
            'Authorization': 'Bearer ' + self.token,
            'Content-Type': 'application/json',
            'User-Agent': 'sen-agent/' + VERSION,
        })
        with urllib.request.urlopen(req, timeout=20, context=self.ctx) as r:
            return json.loads(r.read().decode() or '{}')


# ---------------------------------------------------------------- SSH accounts
def user_exists(u):
    try:
        pwd.getpwnam(u)
        return True
    except KeyError:
        return False


ADMIN_GROUPS = ('root', 'sudo', 'wheel', 'admin')


def is_protected(u):
    """An existing system or administrator account (root, ubuntu, www-data...). A client with
    that name must never take it over: its password would change, then it would be deleted."""
    try:
        p = pwd.getpwnam(u)
    except KeyError:
        return False
    if p.pw_uid < 1000:
        return True
    for g in ADMIN_GROUPS:
        try:
            e = grp.getgrnam(g)
        except KeyError:
            continue
        if u in e.gr_mem or p.pw_gid == e.gr_gid:
            return True
    return False


def is_clean_secret(x):
    """chpasswd and users.db are line based: a line break would reach another account."""
    return isinstance(x, str) and 0 < len(x) <= 256 and not re.search(r'[\x00-\x1f\x7f]', x)


def usage_file(u):
    return os.path.join(BW_DIR, u + '.usage')


def read_usage(u):
    try:
        with open(usage_file(u)) as f:
            return int(f.read().strip() or 0)
    except (OSError, ValueError):
        return 0


def ensure_group():
    if run(['getent', 'group', GROUP]).returncode != 0:
        run(['groupadd', GROUP])


def set_lock(u, locked):
    if locked:
        run(['usermod', '-L', u])
        run(['pkill', '-KILL', '-u', u])
    else:
        run(['usermod', '-U', u])


def apply_ssh(state, wanted):
    """wanted: {user: account} for kind ssh."""
    ensure_group()
    managed = state['managed']
    for u in [x for x in wanted if managed.get(x) != 'ssh' and is_protected(x)]:
        log(f'{u} est un compte du système : ignoré, renommez ce client dans le panel')
        wanted.pop(u)
    for u, a in wanted.items():
        secret = a['secret']
        if not user_exists(u):
            r = run(['useradd', '-m', '-s', '/usr/sbin/nologin', '--badname', u])
            if r is None or r.returncode != 0:
                r = run(['useradd', '-m', '-s', '/usr/sbin/nologin', u])
            if r is None or r.returncode != 0:
                log(f'création impossible de {u}: {(r.stderr if r else "").strip()}')
                continue
            log(f'compte SSH créé : {u}')
            state['pw'].pop(u, None)
            state['locked'][u] = False
            state['last_usage'][u] = read_usage(u)
        elif managed.get(u) != 'ssh':
            log(f'compte SSH existant repris : {u}')
            state['last_usage'].setdefault(u, read_usage(u))
            state['pw'].pop(u, None)
            state['locked'].pop(u, None)
            run(['chage', '-E', '-1', u])  # expiry is enforced by the master
        managed[u] = 'ssh'
        run(['usermod', '-aG', GROUP, u]) if u not in state['pw'] else None
        if state['pw'].get(u) != secret:
            r = run(['chpasswd'], f'{u}:{secret}\n')
            if r is not None and r.returncode == 0:
                state['pw'][u] = secret
        want_locked = not a['active']
        if state['locked'].get(u) != want_locked:
            set_lock(u, want_locked)
            state['locked'][u] = want_locked
            log(f'{u} {"bloqué" if want_locked else "actif"}')

    # Accounts the master no longer wants here (deleted or migrated away)
    gone = [x for x, k in managed.items() if k == 'ssh' and x not in wanted]
    for u in gone:
        run(['pkill', '-KILL', '-u', u])
        run(['userdel', '-r', u])
        for f in [usage_file(u)]:
            try:
                os.remove(f)
            except OSError:
                pass
        for d in (state['pw'], state['locked'], state['last_usage'], managed):
            d.pop(u, None)
        log(f'compte SSH supprimé : {u}')

    write_users_db(wanted, set(managed) | set(gone))   # their users.db lines go too


def write_users_db(wanted, managed_users):
    """Managed lines: user:password::maxConn:0 (no expiry/quota: the master enforces them)."""
    try:
        with open(USERS_DB) as f:
            lines = [l.rstrip('\n') for l in f if l.strip()]
    except OSError:
        lines = []
    keep = [l for l in lines if l.split(':', 1)[0] not in managed_users and l.split(':', 1)[0] not in wanted]
    ours = [f"{u}:{a['secret']}::{int(a.get('maxConn') or 1)}:0" for u, a in sorted(wanted.items())]
    new = '\n'.join(keep + ours) + '\n'
    old = '\n'.join(lines) + '\n'
    if new != old:
        write_atomic(USERS_DB, new, 0o600)


def online_sessions(users):
    counts = {}
    r = run(['ps', '-C', 'sshd,sshd-session', '-o', 'uid='])
    if r is None:
        return counts
    by_uid = {}
    for u in users:
        try:
            by_uid[pwd.getpwnam(u).pw_uid] = u
        except KeyError:
            pass
    for line in r.stdout.split():
        try:
            uid = int(line)
        except ValueError:
            continue
        if uid in by_uid:
            counts[by_uid[uid]] = counts.get(by_uid[uid], 0) + 1
    return counts


def start_time(pid):
    """Start time of a process (clock ticks): a reused pid is then a new session."""
    try:
        with open(f'/proc/{pid}/stat') as f:
            return f.read().rsplit(')', 1)[1].split()[19]
    except (OSError, IndexError):
        return None


def read_wchar(pid):
    try:
        with open(f'/proc/{pid}/io') as f:
            for line in f:
                if line.startswith('wchar:'):
                    return int(line.split()[1])
    except (OSError, ValueError, IndexError):
        pass
    return None


def collect_ssh_usage(state):
    """Bytes moved by each SSH session, read from its sshd process (/proc/<pid>/io wchar:
    client download + upload, the same measure the limiter uses). Counted here so the
    reports do not depend on the limiter running, or on its version, on this server."""
    by_uid = {}
    for u, kind in state['managed'].items():
        if kind != 'ssh':
            continue
        try:
            by_uid[pwd.getpwnam(u).pw_uid] = u
        except KeyError:
            pass
    r = run(['ps', '-C', 'sshd,sshd-session', '-o', 'pid=,uid='])
    if r is None:
        return
    io = state.setdefault('io', {})
    baseline = not state.get('io_ready')  # first run: sessions already open are not re-counted
    seen = set()
    for line in r.stdout.splitlines():
        parts = line.split()
        if len(parts) != 2 or not parts[0].isdigit() or not parts[1].isdigit():
            continue
        u = by_uid.get(int(parts[1]))
        if not u:
            continue  # root-owned privsep monitor, or an account not managed here
        w, born = read_wchar(parts[0]), start_time(parts[0])
        if w is None or born is None:
            continue
        key = f'{parts[0]}:{born}'
        seen.add(key)
        prev = io.get(key) or io.get(parts[0])   # agents before 1.6 stored the pid alone
        if prev is None or prev[0] != u:
            delta = 0 if baseline else w  # new session: everything since it started
        else:
            delta = w - prev[1] if w >= prev[1] else w
        io[key] = [u, w]
        if delta > 0:
            state['pending'][u] = state['pending'].get(u, 0) + delta
    for pid in [k for k in io if k not in seen]:
        io.pop(pid, None)
    state['io_ready'] = True


# ---------------------------------------------------------------- V2Ray (Xray)
def xray_settings():
    v = read_vars(XRAY_SETTINGS)
    return {
        'vless_port': int(v.get('XRAY_VLESS_PORT') or 10001),
        'trojan_port': int(v.get('XRAY_TROJAN_PORT') or 10002),
        'api_port': int(v.get('XRAY_API_PORT') or 10085),
        'vless_path': v.get('XRAY_VLESS_PATH') or '/vless',
        'trojan_path': v.get('XRAY_TROJAN_PATH') or '/trojan',
        'vmess_port': int(v.get('XRAY_VMESS_PORT') or 10003),
        'ss_port': int(v.get('XRAY_SS_PORT') or 10004),
        'vmess_path': v.get('XRAY_VMESS_PATH') or '/vmess',
        'ss_path': v.get('XRAY_SS_PATH') or '/ss',
    }


def xray_config(users, s):
    def inbound(tag, port, proto, path, clients):
        if proto == 'vless':
            settings = {'clients': clients, 'decryption': 'none'}
        elif proto == 'shadowsocks':
            settings = {'clients': clients, 'network': 'tcp,udp'}
        else:
            settings = {'clients': clients}
        return {
            'tag': tag, 'listen': '127.0.0.1', 'port': port, 'protocol': proto, 'settings': settings,
            # Real client IP from X-Forwarded-For (added by CloudFront / the relays): Xray sees
            # every connection from 127.0.0.1 (HAProxy) and does not count localhost as online.
            'streamSettings': {'network': 'ws', 'security': 'none', 'wsSettings': {'path': path},
                               'sockopt': {'trustedXForwardedFor': ['X-Forwarded-For']}},
            'sniffing': {'enabled': True, 'destOverride': ['http', 'tls', 'quic']},
        }
    return {
        'log': {'loglevel': 'warning', 'access': 'none'},
        'api': {'tag': 'api', 'services': ['HandlerService', 'StatsService']},
        'stats': {},
        'policy': {
            'levels': {'0': {'statsUserUplink': True, 'statsUserDownlink': True, 'statsUserOnline': True,
                             'handshake': 8, 'connIdle': 600, 'bufferSize': 512}},
            'system': {'statsInboundUplink': False, 'statsInboundDownlink': False},
        },
        'inbounds': [
            {'tag': 'api', 'listen': '127.0.0.1', 'port': s['api_port'], 'protocol': 'dokodemo-door', 'settings': {'address': '127.0.0.1'}},
            inbound(TAG_VLESS, s['vless_port'], 'vless', s['vless_path'], [{'id': x, 'email': u, 'level': 0} for u, x in users]),
            inbound(TAG_TROJAN, s['trojan_port'], 'trojan', s['trojan_path'], [{'password': x, 'email': u, 'level': 0} for u, x in users]),
            # Surfeo V2Ray profiles: same users (UUID = VMess id / Shadowsocks password)
            inbound(TAG_VMESS, s['vmess_port'], 'vmess', s['vmess_path'], [{'id': x, 'email': u, 'level': 0} for u, x in users]),
            inbound(TAG_SS, s['ss_port'], 'shadowsocks', s['ss_path'],
                    [{'password': x, 'method': SS_METHOD, 'email': u, 'level': 0} for u, x in users]),
        ],
        'outbounds': [
            {'tag': 'direct', 'protocol': 'freedom', 'settings': {'domainStrategy': 'UseIPv4'}},
            {'tag': 'blocked', 'protocol': 'blackhole'},
        ],
        'routing': {'domainStrategy': 'AsIs', 'rules': [
            {'type': 'field', 'inboundTag': ['api'], 'outboundTag': 'api'},
            {'type': 'field', 'ip': ['127.0.0.0/8', '10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '169.254.0.0/16',
                                     '100.64.0.0/10', '::1/128', 'fc00::/7', 'fe80::/10'], 'outboundTag': 'blocked'},
            {'type': 'field', 'protocol': ['bittorrent'], 'outboundTag': 'blocked'},
        ]},
    }


def xray_api(s, sub, flags, positional):
    return run([XRAY_BIN, 'api', sub, f"--server=127.0.0.1:{s['api_port']}"] + flags + positional)


def applied_xray_users():
    """Users of the running config, or None when it must be rewritten (missing, unreadable,
    or written by an older agent without the VMess / Shadowsocks inbounds)."""
    try:
        with open(XRAY_CFG) as f:
            cfg = json.load(f)
        tags = {i.get('tag') for i in cfg.get('inbounds', [])}
        if not set(XRAY_USER_TAGS) <= tags:
            return None
        if not cfg.get('policy', {}).get('levels', {}).get('0', {}).get('statsUserOnline'):
            return None   # older agent: no online counting yet
        ib = next(i for i in cfg.get('inbounds', []) if i.get('tag') == TAG_VLESS)
        return [(c['email'], c['id']) for c in ib['settings']['clients']]
    except Exception:  # noqa: BLE001
        return None


def apply_xray(state, accounts):
    if not os.path.exists(XRAY_BIN):
        return
    s = xray_settings()
    managed = state['managed']
    wanted_all = {a['user']: a for a in accounts}
    for u in wanted_all:
        managed[u] = 'xray'
    for u in [x for x, k in managed.items() if k == 'xray' and x not in wanted_all]:
        managed.pop(u, None)
    # Xray refuse de démarrer si deux utilisateurs ont le même nom (casse ignorée) : on garde le premier
    users, seen = [], set()
    for u, x in sorted((a['user'], a['secret']) for a in accounts if a['active']):
        if u.lower() in seen:
            log(f'Xray : nom en double ignoré ({u}), renommez ce compte dans le panel')
            continue
        seen.add(u.lower())
        users.append((u, x))
    applied = applied_xray_users()
    text = json.dumps(xray_config(users, s), indent=2)
    running = run(['systemctl', 'is-active', '--quiet', 'xray'])
    running = running is not None and running.returncode == 0
    if applied is not None and sorted(applied) == users and running:
        return
    write_atomic(XRAY_CFG, text, 0o644)
    if applied is None or not running:
        run(['systemctl', 'restart', 'xray'])
        log(f'Xray (re)démarré avec {len(users)} compte(s)')
        return
    remove = sorted({u for u, x in applied} - {u for u, x in users} | {u for u, x in set(applied) - set(users)})
    add = sorted(set(users) - set(applied))
    ok = True
    if remove:
        for tag in XRAY_USER_TAGS:
            xray_api(s, 'rmu', [f'-tag={tag}'], remove)
    if add:
        partial = xray_config(add, s)
        fd, path = tempfile.mkstemp(suffix='.json')
        with os.fdopen(fd, 'w') as f:
            json.dump({'inbounds': [i for i in partial['inbounds'] if i['tag'] != 'api']}, f)
        r = xray_api(s, 'adu', [], [path])
        os.remove(path)
        ok = r is not None and r.returncode == 0
    if not ok:
        run(['systemctl', 'restart', 'xray'])
        log('API Xray indisponible : redémarrage')
    else:
        log(f'Xray : +{len(add)} / -{len(remove)} compte(s) (sans coupure)')


def collect_xray_usage(state):
    if not os.path.exists(XRAY_BIN):
        return
    s = xray_settings()
    r = run([XRAY_BIN, 'api', 'statsquery', f"--server=127.0.0.1:{s['api_port']}", '-pattern', 'user>>>', '-reset'])
    if r is None or r.returncode != 0 or not r.stdout.strip():
        return
    try:
        data = json.loads(r.stdout)
    except ValueError:
        return
    for st in data.get('stat', []) or []:
        m = re.match(r'^user>>>(.+)>>>traffic>>>(uplink|downlink)$', st.get('name', ''))
        if not m:
            continue
        try:
            v = int(st.get('value') or 0)
        except (TypeError, ValueError):
            v = 0
        if v > 0:
            state['pending'][m.group(1)] = state['pending'].get(m.group(1), 0) + v


def xray_online(state):
    """Devices online per V2Ray user = distinct client IPs with an open connection
    (Xray statsUserOnline, real IP from X-Forwarded-For)."""
    if not os.path.exists(XRAY_BIN):
        return {}
    users = {u for u, k in state['managed'].items() if k == 'xray'}
    if not users:
        return {}
    s = xray_settings()
    srv = f"--server=127.0.0.1:{s['api_port']}"
    r = run([XRAY_BIN, 'api', 'statsgetallonlineusers', srv])
    if r is None or r.returncode != 0 or not r.stdout.strip():
        return {}
    try:
        names = json.loads(r.stdout).get('users') or []
    except ValueError:
        return {}
    out = {}
    for name in names:
        m = re.match(r'^user>>>(.+)>>>online$', str(name))
        if not m or m.group(1) not in users:
            continue
        q = run([XRAY_BIN, 'api', 'statsonline', srv, '-email', m.group(1)])
        try:
            n = int(json.loads(q.stdout).get('stat', {}).get('value') or 0) if q and q.returncode == 0 else 0
        except (ValueError, TypeError, AttributeError):
            n = 0
        if n > 0:
            out[m.group(1)] = n
    return out


# ---------------------------------------------------------------- metrics
def default_iface():
    r = run(['ip', '-4', 'route', 'show', 'default'])
    m = re.search(r'dev (\S+)', r.stdout if r else '')
    return m.group(1) if m else None


def cert_sha256(state):
    """SHA-256 of the certificate served on port 443 (HAProxy, often self-signed "sen").
    Surfeo pins it for V2Ray profiles marked "certificat auto-signé" (Xray 26 removed
    allowInsecure). Checked every 10 minutes."""
    now = time.time()
    cached = state.get('cert') or {}
    if cached.get('at', 0) > now - 600:
        return cached.get('fp')
    fp = None
    try:
        import hashlib
        pem = ssl.get_server_certificate(('127.0.0.1', 443), timeout=5)
        fp = hashlib.sha256(ssl.PEM_cert_to_DER_cert(pem)).hexdigest()
    except Exception:  # noqa: BLE001
        fp = None
    state['cert'] = {'at': now, 'fp': fp}
    return fp


def metrics(state, sessions):
    out = {'agent': VERSION, 'cpus': os.cpu_count() or 1, 'sessions': sessions}
    fp = cert_sha256(state)
    if fp:
        out['certSha256'] = fp
    try:
        out['load1'] = os.getloadavg()[0]
    except OSError:
        pass
    # Real CPU use since the previous cycle (/proc/stat), average and busiest core.
    # The load average is NOT a CPU %: a load of 6 on 6 cores can mean 50 % CPU.
    try:
        cur = {}
        with open('/proc/stat') as f:
            for line in f:
                if line.startswith('cpu'):
                    p = line.split()
                    v = [int(x) for x in p[1:]]
                    idle = v[3] + (v[4] if len(v) > 4 else 0)
                    cur[p[0]] = [sum(v[:8]), idle]
        prev = state.get('cpu') or {}
        pcts = {}
        for name, (tot, idle) in cur.items():
            if name in prev:
                dt, di = tot - prev[name][0], idle - prev[name][1]
                if dt > 0:
                    pcts[name] = max(0, min(100, round(100 * (dt - di) / dt)))
        state['cpu'] = cur
        if 'cpu' in pcts:
            out['cpuPct'] = pcts['cpu']
            cores = [v for k, v in pcts.items() if k != 'cpu']
            if cores:
                out['cpuMaxCore'] = max(cores)
                out['coresSaturated'] = sum(1 for c in cores if c >= 90)
    except (OSError, ValueError, IndexError):
        pass
    # badvpn instances (sen-udpgw): processes and their connections
    try:
        r = run(['pgrep', '-c', 'badvpn-udpgw'])
        out['udpgw'] = int(r.stdout.strip()) if r and r.stdout.strip().isdigit() else 0
    except Exception:  # noqa: BLE001
        pass
    try:
        mem = {}
        with open('/proc/meminfo') as f:
            for line in f:
                k, v = line.split(':', 1)
                mem[k] = int(v.split()[0])
        out['memPct'] = round((mem['MemTotal'] - mem.get('MemAvailable', 0)) / mem['MemTotal'] * 100)
    except (OSError, KeyError, ValueError, ZeroDivisionError):
        pass
    iface = default_iface()
    if iface:
        try:
            rx = int(open(f'/sys/class/net/{iface}/statistics/rx_bytes').read())
            tx = int(open(f'/sys/class/net/{iface}/statistics/tx_bytes').read())
            now = time.time()
            prev = state.get('net')
            if prev and now > prev[0]:
                out['rxMbps'] = round((rx - prev[1]) * 8 / (now - prev[0]) / 1e6, 1)
                out['txMbps'] = round((tx - prev[2]) * 8 / (now - prev[0]) / 1e6, 1)
            state['net'] = [now, rx, tx]
        except (OSError, ValueError):
            pass
    r = run(['systemctl', 'is-active', 'xray'])
    out['xray'] = bool(r and r.stdout.strip() == 'active')
    r = run(['sysctl', '-n', 'net.ipv4.tcp_congestion_control'])
    out['cc'] = r.stdout.strip() if r else ''
    return out


# ---------------------------------------------------------------- main loop
def explain(e):
    """Readable reason for a failed call to the master."""
    if isinstance(e, urllib.error.HTTPError) and e.code == 401:
        return ('jeton refusé (401) : le jeton a été régénéré ou le serveur est désactivé dans le panel. '
                'Relance la commande du panel (Admin > Serveurs > Nouvelle commande) avec --relink')
    return str(e)


def send_report(master, state, online, load):
    """Sends the waiting batch first, then what was counted since. False when the master did
    not answer: the same batch, with the same number, goes again at the next cycle."""
    while True:
        if not state['batch'] and state['pending']:
            state['batch'] = {'id': uuid.uuid4().hex, 'usage': state['pending']}
            state['pending'] = {}
            save_state(state)   # the number must survive a restart, or it could count twice
        batch = state['batch']
        body = {'usage': batch['usage'] if batch else {}, 'online': online, 'metrics': load}
        if batch:
            body['id'] = batch['id']
        try:
            master.call('POST', '/report', body)
        except Exception as e:  # noqa: BLE001
            log(f'rapport non envoyé (gardé pour plus tard) : {explain(e)}')
            return False
        state['batch'] = None
        if not state['pending']:
            return True


def cycle(master, state):
    # Counted first: the sessions of an account that is paused or deleted below still count
    collect_ssh_usage(state)
    collect_xray_usage(state)
    save_state(state)
    try:
        desired = master.call('GET', '/state')
    except Exception as e:  # noqa: BLE001
        desired = None
        log(f'maître injoignable : {explain(e)}')

    if desired is not None:
        accounts = [a for a in desired.get('accounts', [])
                    if USER_RE.match(str(a.get('user', ''))) and is_clean_secret(a.get('secret'))]
        ssh = {a['user']: a for a in accounts if a.get('kind') == 'ssh'}
        xray = [a for a in accounts if a.get('kind') == 'xray']
        apply_ssh(state, ssh)
        apply_xray(state, xray)

    online = online_sessions([u for u, k in state['managed'].items() if k == 'ssh'])
    online.update(xray_online(state))   # V2Ray users: devices online (distinct IPs)
    send_report(master, state, online, metrics(state, sum(online.values())))
    save_state(state)
    return desired is not None


def main():
    conf = read_vars(CONF)
    if not conf.get('MASTER_URL') or not conf.get('NODE_TOKEN'):
        log(f'{CONF} incomplet (MASTER_URL, NODE_TOKEN)')
        sys.exit(1)
    master = Master(conf)
    state = load_state()
    once = '--once' in sys.argv
    stop = threading.Event()
    for sig in (signal.SIGTERM, signal.SIGINT):
        signal.signal(sig, lambda *_: stop.set())
    while not stop.is_set():
        started = time.time()
        # agent.conf re-read every cycle: a new token works without a restart
        fresh = read_vars(CONF)
        if fresh.get('MASTER_URL') and fresh.get('NODE_TOKEN'):
            master = Master(fresh)
        ok = False
        try:
            ok = cycle(master, state)
        except Exception as e:  # noqa: BLE001
            log(f'erreur de cycle : {e}')
        if once:
            sys.exit(0 if ok else 1)
        end = max(started + INTERVAL, time.time() + SAMPLE)
        while time.time() < end and not stop.wait(min(SAMPLE, max(0.1, end - time.time()))):
            try:
                collect_ssh_usage(state)
            except Exception as e:  # noqa: BLE001
                log(f'erreur de mesure : {e}')
    save_state(state)


if __name__ == '__main__':
    main()
