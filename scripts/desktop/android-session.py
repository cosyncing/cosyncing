"""Pair the Android app with a server on this hosted machine, open a session and look at it. Never merged."""
import base64, html, json, os, re, subprocess, sys, time, uuid

ADB, OUT, APP = os.environ['ADB'], 'output/upgrade-trial', 'com.cosyncing.client'
HOME = os.path.expanduser('~')
os.makedirs(OUT, exist_ok=True)
steps = []


def sh(*a, **k):
    return subprocess.run(a, capture_output=True, timeout=k.pop('timeout', 120), **k)


def adb(*a, **k):
    return sh(ADB, *a, **k)


def note(step, ok, seen=''):
    steps.append([step, ok, seen])
    print('ok  ' if ok else 'FAIL', step, seen, flush=True)
    json.dump(steps, open(f'{OUT}/{OUT_PREFIX}steps.json', 'w'), indent=1)


def shot(name):
    open(f'{OUT}/{OUT_PREFIX}{name}.png', 'wb').write(adb('exec-out', 'screencap', '-p').stdout)


def nodes():
    for _ in range(3):
        adb('shell', 'uiautomator', 'dump', '/sdcard/ui.xml')
        text = adb('exec-out', 'cat', '/sdcard/ui.xml').stdout.decode('utf8', 'replace')
        found = []
        for n in re.findall(r'<node [^>]*>', text):
            at = dict(re.findall(r'([\w-]+)="([^"]*)"', n))
            b = list(map(int, re.findall(r'-?\d+', at.get('bounds', '[0,0][0,0]'))))
            found.append((html.unescape(at.get('text') or at.get('content-desc') or ''), at.get('class', ''), b))
        if found:
            return found
        time.sleep(2)
    return []


def tap(pattern, kind='', right=False, wait=3):
    for text, cls, b in nodes():
        if re.search(pattern, text) and kind in cls:
            x = b[2] - 60 if right else (b[0] + b[2]) // 2
            adb('shell', 'input', 'tap', str(x), str((b[1] + b[3]) // 2))
            time.sleep(wait)
            return text
    return None


def go(route, wait=14):
    adb('shell', 'am', 'force-stop', APP)
    act = adb('shell', 'cmd', 'package', 'resolve-activity', '--brief', APP).stdout.decode().split()[-1]
    adb('shell', 'am', 'start', '-W', '-n', act, '--es', 'route', f"'{route}'")
    time.sleep(wait)


STAGE = os.environ.get('STAGE', '')
OUT_PREFIX = STAGE and STAGE + '-'
# A conversation of the kind Claude Code writes.
project = f'{HOME}/.claude/projects/-home-runner-demo'
os.makedirs(project, exist_ok=True); os.makedirs(f'{HOME}/demo', exist_ok=True)
sid = '5f0c1d7e-8a51-4c43-9d0e-3b7a2f6c9e10'; path = f'{project}/{sid}.jsonl'
now = time.time(); rows = []; parent = None


def row(kind, content, **extra):
    global parent
    u = str(uuid.uuid4())
    rows.append({'parentUuid': parent, 'isSidechain': False, 'userType': 'external', 'cwd': f'{HOME}/demo', 'sessionId': sid, 'version': '2.1.300',
                 'type': kind, 'uuid': u, 'timestamp': time.strftime('%Y-%m-%dT%H:%M:%S.000Z', time.gmtime(now - 1200 + len(rows) * 10)),
                 'message': {'role': kind, 'content': content, **extra}})
    parent = u


for i in range(8):
    row('user', f'Question {i + 1}: how should the table of contents look on a small screen?')
    row('assistant', [{'type': 'text', 'text': f'Answer {i + 1}. Show the first level only, and open a part with a tap. ' * 4}],
        id=f'msg_{i}', model='claude-opus-5-6', stop_reason='end_turn', type='message', usage={'input_tokens': 900, 'output_tokens': 80})
if STAGE != 'after':
    open(path, 'w').write('\n'.join(map(json.dumps, rows)) + '\n')

health = json.loads(sh('curl', '-s', 'http://127.0.0.1:7734/api/health').stdout or b'{}')
note('server runs', bool(health.get('version')), health.get('version'))
adb('reverse', 'tcp:7734', 'tcp:7734')
if STAGE != 'after':
    cosy = f'{HOME}/.cosyncing/shell-bin/cosy'
    cosy = cosy if os.path.exists(cosy) else f'{HOME}/.cosyncing/bin/cosy'
    offer = json.loads(sh(cosy, 'pair', '--json', '--broker-url', 'http://127.0.0.1:7734').stdout)

    go('/settings/pairing')
    tap('', 'EditText')
    # The link is never printed.
    link = offer['qr']
    for i in range(0, len(link), 30):
        adb('shell', f"input text '{link[i:i + 30]}'"); time.sleep(.5)
    time.sleep(2)
    typed = max((t for t, c, _ in nodes() if 'EditText' in c), key=len, default='')
    note('link is complete', typed == link, [len(typed), len(link)])
    adb('shell', 'input', 'keyevent', '111'); time.sleep(2)
    pressed = tap(r'^Pair device')
    time.sleep(8); shot('1-paired')
    note('pairing was sent', bool(pressed), [t[:80] for t, _, _ in nodes() if t][:8])

ident = base64.urlsafe_b64encode(path.encode()).decode().rstrip('=')
session = f'/sessions/claude/{ident}'
go(session); shot('2-session')
seen = ' '.join(t for t, _, _ in nodes())
note('session opens', 'Answer 8' in seen, seen[:300])
if STAGE == 'before':
    card = 'Get notified when an agent needs you'
    note('card asks', card in seen)
    tap(r'^Not now'); seen = ' '.join(t for t, _, _ in nodes()); shot('3-answered')
    note('card is answered', card not in seen)
    sys.exit(0 if all(s[1] for s in steps) else 1)
if STAGE == 'after':
    note('card stays answered', 'Get notified when an agent needs you' not in seen)

adb('shell', 'cmd', 'overlay', 'enable', 'com.android.internal.display.cutout.emulation.hole'); time.sleep(6)
go(session); shot('3-session-hole')
go('/settings/appearance')
on = tap(r'^Full screen', right=True)
note('full screen switched on', bool(on))
got = tap(r'^Got it$'); note("Android's own hint", True, got)
time.sleep(3); shot('4-settings-full')
go(session); tap(r'^Got it$'); time.sleep(2); shot('5-session-full')
note('runs in full screen', bool(adb('shell', 'pidof', APP).stdout.strip()))
adb('shell', 'input', 'swipe', '540', '900', '540', '1700', '300'); time.sleep(3); shot('6-scrolled-up')
adb('shell', 'input', 'swipe', '540', '1700', '540', '1100', '300'); time.sleep(3); shot('7-reading-down')
adb('shell', 'input', 'swipe', '540', '1100', '540', '1250', '300'); time.sleep(3); shot('8-pulled-back')
more = tap(r'(?i)views and display|more actions|session menu|^more'); time.sleep(2); shot('9-sheet'); note('sheet of the session', bool(more), more)
adb('shell', 'input', 'keyevent', '4'); time.sleep(2)
box = tap('', 'EditText'); time.sleep(3); shot('10-keyboard'); note('message box', True, box)
adb('shell', 'input', 'keyevent', '111'); time.sleep(1)
adb('shell', 'settings', 'put', 'system', 'accelerometer_rotation', '0'); adb('shell', 'settings', 'put', 'system', 'user_rotation', '1'); time.sleep(6); shot('11-landscape')
adb('shell', 'settings', 'put', 'system', 'user_rotation', '0'); time.sleep(4)
go('/sessions'); tap(r'^Got it$'); shot('12-overview')
crash = adb('logcat', '-d', '-b', 'crash').stdout.decode('utf8', 'replace')
note('no crash', not crash.strip(), crash[:1500])
sys.exit(0 if all(s[1] for s in steps) else 1)
