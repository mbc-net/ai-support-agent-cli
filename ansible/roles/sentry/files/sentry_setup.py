#!/usr/bin/python3
"""Root-owned Sentry installation supervisor. Never prints configuration or subprocess output.

State is a recovery guard, not proof that a database migration can be replayed.
An interrupted installer or upgrade always requires operator recovery. No automatic rollback:
an upgrade takes an offline backup first, and restoring it is a separate, explicit operation.
"""
import contextlib
import fcntl
import hashlib
import json
import math
import os
import pathlib
import platform
import re
import secrets
import shutil
import subprocess
import sys
import time
import urllib.request
from urllib.parse import urlsplit

ROOT = pathlib.Path('/var/lib/ai-support-sentry')
SOURCE = pathlib.Path('/opt/ai-support-sentry')
BACKUPS = pathlib.Path('/var/backups/ai-support-sentry')
SCRIPT = '/usr/local/lib/ai-support-sentry/sentry_setup.py'
BIN = '/usr/local/lib/ai-support-sentry/bin'
DOCKER = BIN + '/docker'
UPSTREAM = 'https://github.com/getsentry/self-hosted.git'
UNIT = 'ai-support-sentry-install.service'
PROJECT = 'ai-support-sentry'
LABEL = 'ai.support.sentry.run'
PROJECT_LABEL = 'com.docker.compose.project=' + PROJECT
FQDN = re.compile(r'(?=.{1,253}\Z)(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,63}\Z')
EMAIL = re.compile(r'[A-Za-z0-9._%+\-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,63}\Z')
RUN_ID = re.compile(r'[A-Za-z0-9-]{1,80}\Z')

# Ordered, commit-pinned getsentry/self-hosted releases. Keep in sync with SENTRY_VERSION_CATALOG in
# src/server-setup/sentry-policy.ts (a structural test compares both). An upgrade may move forward
# to any later entry but never skip an entry marked hard_stop (upstream "hard stops").
#   26.10.0: install.sh upgrades PostgreSQL 14 -> 18 data; the sentry image runs as non-root uid 999.
#   26.11.0: ClickHouse 26.8 needs AVX2 on x86_64; sentry.conf.py must use SnubaTSDB.
CATALOG = (
    {'version': '26.9.0', 'commit': '667094ad0b11bb27e6380fc757754c66516b59b4',
     'hard_stop': False, 'avx2': False, 'snuba_tsdb': False},
    {'version': '26.10.0', 'commit': '5f84986651b3c4af1910e1af731d0132f5c7043d',
     'hard_stop': False, 'avx2': False, 'snuba_tsdb': False},
    {'version': '26.10.1', 'commit': '192a826421decd7f8ce6673bb9a299737d0d6916',
     'hard_stop': False, 'avx2': False, 'snuba_tsdb': False},
    {'version': '26.11.0', 'commit': 'ed4000de385bcd8393f588b28bd320d512b2f165',
     'hard_stop': False, 'avx2': True, 'snuba_tsdb': True},
)
# A new installation without sentry_target_version uses the newest catalog entry.
VERSION = CATALOG[-1]['version']
COMMIT = CATALOG[-1]['commit']
SNUBA_TSDB = 'SENTRY_TSDB = "sentry.tsdb.snuba.SnubaTSDB"'

OPERATIONS = ('install', 'upgrade', 'restore')
# Seconds. The unit limit bounds the whole worker; keep below the agent's Ansible cap
# (sentry-policy.ts SENTRY_LONG_OPERATION_TIMEOUT_MS = 140 min for upgrade/restore, 100 min otherwise).
RUNTIME_MAX = {'install': 3600, 'upgrade': 7200, 'restore': 7200}
INSTALLER_TIMEOUT = {'install': 3500, 'upgrade': 4200, 'restore': 4200}
# Worst case after install.sh: compose up (360 s), plugin probe (600 s), local and Caddy health checks.
AFTER_INSTALLER = 1400
# Stopping the stack (compose stop, 900 s cap) before the backup.
STOP_BUDGET = 900
# Conservative archive throughput used to refuse oversized backups before anything stops.
ARCHIVE_BYTES_PER_SECOND = 50 * 1024**2
VOLUME_TIMEOUT = 3600
INSTALL_FLAGS = ['--skip-user-creation', '--no-report-self-hosted-issues', '--no-apply-automatic-config-updates']

# Volumes upstream declares external; the rest of the project's volumes carry the Compose prefix.
EXTERNAL_VOLUMES = ('sentry-clickhouse', 'sentry-data', 'sentry-kafka', 'sentry-postgres', 'sentry-redis',
                    'sentry-seaweedfs')
INTERRUPTED_POSTGRES_UPGRADE = 'sentry-postgres-new'
VOLUME_NAME = re.compile(r'[A-Za-z0-9][A-Za-z0-9_.-]{0,127}\Z')
# Upstream install.sh already pulled busybox; the backup reuses that local image (never pulled here).
HELPER_IMAGE = 'busybox'
KEEP_BACKUPS = 2
BACKUP_MARGIN = 20 * 1024**3
BACKUP_FILES = ('.env.custom', 'nginx.conf', 'sentry/config.yml', 'sentry/sentry.conf.py',
                'sentry/enhance-image.sh', 'sentry/ai-support-requirements.txt', 'sentry/ai-support-oidc.json',
                'sentry/.dockerignore', 'relay/config.yml', 'relay/credentials.json', 'symbolicator/config.yml')
# Role-managed files that decide the built image; absent in a backup means absent after restore.
MANAGED_IMAGE_FILES = ('sentry/enhance-image.sh', 'sentry/ai-support-requirements.txt', 'sentry/ai-support-oidc.json')
# config.json (installation secrets) and the lock are never backed up.
BACKUP_STATE_FILES = ('state.json', 'launchpad-secret.json', 'caddy-managed')

OIDC_REQUIREMENT = ('sentry-auth-oidc==9.1.1 '
                    '--hash=sha256:c5b1bef80cf8754fde4191fed5a76bde6cda8da93344280d3f81abb522801d8f\n')
OIDC_VERSION = '9.1.1'
OIDC_SETTINGS = 'ai-support-oidc.json'
ENHANCE_HEADER = '#!/bin/bash\n# Managed by the AI Support Agent sentry role. Local edits are replaced.\n'
ENHANCE_SCRIPT = (ENHANCE_HEADER + 'set -euo pipefail\n'
                  'pip install --no-cache-dir --no-deps --only-binary=:all: --require-hashes '
                  '-r /usr/src/sentry/ai-support-requirements.txt\n')
OIDC_CLIENT_ID = re.compile(r'[A-Za-z0-9._~-]{1,128}\Z')
OIDC_DISPLAY = re.compile(r'[A-Za-z0-9][A-Za-z0-9 ._()-]{0,63}\Z')
OIDC_SCOPE = re.compile(r'[A-Za-z0-9_:/.-]+(?: [A-Za-z0-9_:/.-]+)*\Z')
COGNITO_DOMAIN = re.compile(r'[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.auth\.[a-z]{2}(?:-[a-z]+)+-\d\.amazoncognito\.com\Z')
COGNITO_ISSUER = re.compile(r'cognito-idp\.[a-z]{2}(?:-[a-z]+)+-\d\.amazonaws\.com\Z')
COGNITO_PATHS = {'authorization_endpoint': '/oauth2/authorize', 'token_endpoint': '/oauth2/token',
                 'userinfo_endpoint': '/oauth2/userInfo'}

ERROR_CODES = {'prepared': 'install_failed', 'installing': 'install_failed', 'backing-up': 'backup_failed',
               'upgrading': 'upgrade_failed', 'restoring': 'restore_failed', 'installed': 'start_failed',
               'complete': 'start_failed'}


def run(args, *, data=None, cwd=None, timeout=300, env=None, public_files=False):
    # Callers receive only a fixed stage name on error. Docker/Sentry errors may contain secrets.
    result = subprocess.run(args, input=data, text=True, stdout=subprocess.PIPE,
                            stderr=subprocess.PIPE, cwd=cwd, timeout=timeout, env=env,
                            umask=0o022 if public_files else -1)
    if result.returncode:
        raise RuntimeError('Command failed during ' + pathlib.Path(args[0]).name)
    return result.stdout.strip()


def stream(args, *, stdin=None, stdout=None, timeout=VOLUME_TIMEOUT, env=None):
    # Binary streaming for volume archives; output never reaches logs.
    result = subprocess.run(args, stdin=stdin if stdin is not None else subprocess.DEVNULL,
                            stdout=stdout if stdout is not None else subprocess.DEVNULL,
                            stderr=subprocess.DEVNULL, timeout=timeout, env=env)
    if result.returncode:
        raise RuntimeError('Command failed during ' + pathlib.Path(args[0]).name)


def atomic_json(file, value):
    file.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    temporary = file.with_suffix('.tmp')
    fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_TRUNC | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, 'w') as stream_:
        json.dump(value, stream_)
        stream_.flush()
        os.fsync(stream_.fileno())
    os.replace(temporary, file)
    os.chmod(file, 0o600)
    fsync_directory(file.parent)


def fsync_directory(directory):
    # Make the rename durable: phase transitions are the recovery guard after a power loss.
    fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def run_input(run_id):
    # start() moves the role's config.json here, so a later rejected start never touches a queued run.
    return ROOT / ('config-' + run_id + '.json')


def state():
    file = ROOT / 'state.json'
    return json.loads(file.read_text()) if file.exists() else {}


def save_state(value):
    atomic_json(ROOT / 'state.json', value)


def catalog_entry(version=None, commit=None):
    for index, entry in enumerate(CATALOG):
        if (version is not None and entry['version'] == version) or (commit is not None and entry['commit'] == commit):
            return index, entry
    raise ValueError('Unsupported Sentry version; only catalog versions are allowed')


def installed_entry(current):
    return catalog_entry(commit=current.get('commit'))


def upgrade_path(current_index, target_index):
    if target_index < current_index:
        raise ValueError('Sentry downgrade is not supported; restore a pre-upgrade backup instead')
    for entry in CATALOG[current_index + 1:target_index]:
        if entry['hard_stop']:
            raise ValueError('Upgrade must stop at hard-stop version ' + entry['version'] + ' first')


def https_url(value, name):
    # Endpoints are server-side settings of the Sentry web process: https only, public FQDN, no
    # credentials, query or fragment (the plugin appends its own query to the userinfo endpoint).
    if (not isinstance(value, str) or not 0 < len(value) <= 2048
            or any(not 0x21 <= ord(char) <= 0x7e for char in value)):
        raise ValueError('Invalid ' + name)
    parts = urlsplit(value)
    try:
        port = parts.port
    except ValueError:
        raise ValueError('Invalid ' + name) from None
    host = parts.hostname or ''
    if (parts.scheme != 'https' or parts.username is not None or parts.password is not None or parts.query
            or parts.fragment or port not in (None, 443) or not FQDN.fullmatch(host)
            or host.lower().endswith(('.local', '.localhost', '.internal'))):
        raise ValueError('Invalid ' + name)
    return host.lower(), parts.path


def validate_oidc(c):
    if type(c.get('oidc_enabled')) is not bool:
        raise ValueError('Invalid oidc_enabled')
    for key in ('oidc_client_id', 'oidc_client_secret', 'oidc_authorization_endpoint', 'oidc_token_endpoint',
                'oidc_userinfo_endpoint', 'oidc_issuer', 'oidc_scope'):
        if not isinstance(c.get(key, ''), str):
            raise ValueError('Invalid ' + key)
    if not c['oidc_enabled']:
        return
    if not OIDC_CLIENT_ID.fullmatch(c.get('oidc_client_id', '')):
        raise ValueError('Invalid oidc_client_id')
    secret = c.get('oidc_client_secret', '')
    if not 0 < len(secret) <= 512 or any(not 0x20 <= ord(char) <= 0x7e for char in secret):
        raise ValueError('Invalid oidc_client_secret')
    hosts = {key: https_url(c.get('oidc_' + key), 'oidc_' + key) for key in COGNITO_PATHS}
    # Amazon Cognito hosted UI domains expose fixed OAuth paths on one host.
    if any(COGNITO_DOMAIN.fullmatch(host) for host, _ in hosts.values()):
        if len({host for host, _ in hosts.values()}) != 1 or any(
                hosts[key][1] != path for key, path in COGNITO_PATHS.items()):
            raise ValueError('Cognito OIDC endpoints must be /oauth2/authorize, /oauth2/token and '
                             '/oauth2/userInfo on the same domain')
    issuer = c.get('oidc_issuer', '')
    if issuer.startswith('https://'):
        host, path = https_url(issuer, 'oidc_issuer')
        if COGNITO_ISSUER.fullmatch(host) and not re.fullmatch(r'/[a-z]{2}(?:-[a-z]+)+-\d_[A-Za-z0-9]+', path):
            raise ValueError('Invalid oidc_issuer')
    elif not OIDC_DISPLAY.fullmatch(issuer):
        raise ValueError('Invalid oidc_issuer')
    scope = c.get('oidc_scope', '')
    if len(scope) > 256 or not OIDC_SCOPE.fullmatch(scope) or not {'openid', 'email'} <= set(scope.split(' ')):
        raise ValueError('Invalid oidc_scope; openid and email are required')


def validate_config(c, operation='install'):
    if c.get('profile') not in ('errors-only', 'feature-complete'):
        raise ValueError('Invalid profile')
    if c.get('proxy_mode') not in ('external', 'caddy'):
        raise ValueError('Invalid proxy_mode')
    if not isinstance(c.get('domain'), str) or not FQDN.fullmatch(c['domain']):
        raise ValueError('Invalid domain')
    for name in ('admin_email', 'acme_email', 'mail_from'):
        value = c.get(name, '')
        if not isinstance(value, str) or (value and not EMAIL.fullmatch(value)):
            raise ValueError('Invalid ' + name)
    # Upgrades keep the existing administrator; installation creates or confirms it.
    if operation == 'install' and (not c.get('admin_email') or not isinstance(c.get('admin_password'), str)
                                   or len(c['admin_password']) < 12):
        raise ValueError('Administrator email and password (12+ characters) required')
    for key, low, high in [('retention_days', 1, 365), ('smtp_port', 1, 65535)]:
        if type(c.get(key)) is not int or not low <= c[key] <= high:
            raise ValueError('Invalid ' + key)
    if type(c.get('smtp_tls')) is not bool:
        raise ValueError('Invalid smtp_tls')
    host = c.get('smtp_host', '')
    if not isinstance(host, str) or (host and not FQDN.fullmatch(host)):
        raise ValueError('Invalid smtp_host')
    for key in ('smtp_user', 'smtp_password'):
        if not isinstance(c.get(key), str) or '\x00' in c[key]:
            raise ValueError('Invalid ' + key)
    if c['proxy_mode'] == 'caddy' and not c.get('acme_email'):
        raise ValueError('acme_email required for automatic HTTPS')
    target = c.get('target_version', '')
    if not isinstance(target, str) or (target and target not in [entry['version'] for entry in CATALOG]):
        raise ValueError('Invalid target_version')
    if operation == 'upgrade' and not target:
        raise ValueError('target_version is required for upgrade')
    validate_oidc(c)


def launchpad_secret():
    file = ROOT / 'launchpad-secret.json'
    if not file.exists():
        atomic_json(file, {'secret': secrets.token_hex(32)})
    value = json.loads(file.read_text()).get('secret')
    if not isinstance(value, str) or not re.fullmatch(r'[a-f0-9]{64}', value):
        raise ValueError('Invalid stored Launchpad secret; manual recovery required')
    return value


def render_env(c, rpc_secret):
    # Only enums, a validated integer and literals. This file is sourced by upstream bash.
    if not re.fullmatch(r'[a-f0-9]{64}', rpc_secret):
        raise ValueError('Invalid Launchpad secret')
    return '\n'.join(['COMPOSE_PROJECT_NAME=' + PROJECT,
                      'COMPOSE_PROFILES=' + c['profile'],
                      'SENTRY_BIND=127.0.0.1:9000',
                      'LAUNCHPAD_RPC_SHARED_SECRET=' + rpc_secret,
                      'SENTRY_EVENT_RETENTION_DAYS=' + str(c['retention_days']), ''])


def render_config(c):
    # JSON is a YAML subset: secrets stay data, including quotes, newlines and dollar signs.
    values = {'system.url-prefix': 'https://' + c['domain'],
              'system.internal-url-prefix': 'http://web:9000',
              # Accounts come from the administrator or SSO membership, never from open sign-up.
              'auth.allow-registration': False,
              'mail.backend': 'smtp' if c['smtp_host'] else 'dummy'}
    if c['smtp_host']:
        values.update({'mail.host': c['smtp_host'], 'mail.port': c['smtp_port'],
                       'mail.username': c['smtp_user'], 'mail.password': c['smtp_password'],
                       'mail.use-tls': c['smtp_tls'], 'mail.use-ssl': False})
        if c['mail_from']:
            values['mail.from'] = c['mail_from']
    return json.dumps(values)


def write_sentry_config(file, c):
    # PyYAML ships with the Ansible target dependency installed by this role.
    import yaml
    existing = yaml.safe_load(file.read_text()) if file.exists() else {}
    existing = existing or {}
    key = existing.get('system.secret-key')
    if not key or key == '!!changeme!!':
        key = secrets.token_urlsafe(64)
    existing.update(json.loads(render_config(c)))
    existing['system.secret-key'] = key
    # Do not retain stale SMTP credentials when email is disabled.
    if not c['smtp_host']:
        for name in list(existing):
            if name.startswith('mail.') and name != 'mail.backend':
                del existing[name]
    atomic_json(file, existing)
    # The pinned Sentry image drops to UID/GID 999 before loading configuration.
    # Keep secrets owner-only; the root-owned SOURCE parent remains 0700 on the host.
    os.chown(file, 999, 999)


def replace_block(original, begin, end, block, label):
    if begin in original or end in original:
        if original.count(begin) != 1 or original.count(end) != 1 or original.index(begin) > original.index(end):
            raise ValueError('Invalid managed ' + label + ' block; manual recovery required')
        before, after = original[:original.index(begin)], original[original.index(end) + len(end):]
        if not block:
            return before.rstrip('\n') + '\n' + after.lstrip('\n') if after.strip() else before.rstrip('\n') + '\n'
        return before + block + after
    return original if not block else original.rstrip('\n') + '\n\n' + block


def write_proxy_config(file, c):
    # Append managed settings after upstream defaults, preserving administrator edits.
    begin = '# BEGIN AI SUPPORT SENTRY HTTPS\n'
    end = '# END AI SUPPORT SENTRY HTTPS\n'
    original = file.read_text()
    block = (begin + "SECURE_PROXY_SSL_HEADER = ('HTTP_X_FORWARDED_PROTO', 'https')\n"
             'USE_X_FORWARDED_HOST = True\nSESSION_COOKIE_SECURE = True\n'
             'CSRF_COOKIE_SECURE = True\nSOCIAL_AUTH_REDIRECT_IS_HTTPS = True\n'
             'CSRF_TRUSTED_ORIGINS = ' + repr(['https://' + c['domain']]) + '\n'
             # Upstream sentry.conf.py takes precedence over config.yml for mail.from.
             'SENTRY_OPTIONS["mail.from"] = ' + repr(c['mail_from'] or 'sentry@' + c['domain']) + '\n' + end)
    updated = replace_block(original, begin, end, block, 'HTTPS configuration')
    if updated == original:
        return False
    file.write_text(updated)
    os.chmod(file, 0o644)
    return True


OIDC_BEGIN = '# BEGIN AI SUPPORT SENTRY OIDC\n'
OIDC_END = '# END AI SUPPORT SENTRY OIDC\n'
# Static endpoints only: OIDC_DOMAIN discovery runs at import time and crash-loops Sentry when the
# IdP is unreachable (getsentry/sentry-auth-oidc#133). The secret stays in a separate owner-only file.
OIDC_BLOCK = (OIDC_BEGIN +
              'def _ai_support_sentry_oidc():\n'
              '    import json\n'
              '    with open("/etc/sentry/' + OIDC_SETTINGS + '", encoding="utf-8") as stream:\n'
              '        return json.load(stream)\n\n\n'
              '_AI_SUPPORT_SENTRY_OIDC = _ai_support_sentry_oidc()\n'
              'OIDC_CLIENT_ID = _AI_SUPPORT_SENTRY_OIDC["client_id"]\n'
              'OIDC_CLIENT_SECRET = _AI_SUPPORT_SENTRY_OIDC["client_secret"]\n'
              'OIDC_SCOPE = _AI_SUPPORT_SENTRY_OIDC["scope"]\n'
              'OIDC_AUTHORIZATION_ENDPOINT = _AI_SUPPORT_SENTRY_OIDC["authorization_endpoint"]\n'
              'OIDC_TOKEN_ENDPOINT = _AI_SUPPORT_SENTRY_OIDC["token_endpoint"]\n'
              'OIDC_USERINFO_ENDPOINT = _AI_SUPPORT_SENTRY_OIDC["userinfo_endpoint"]\n'
              'OIDC_ISSUER = _AI_SUPPORT_SENTRY_OIDC["issuer"]\n'
              'del _AI_SUPPORT_SENTRY_OIDC, _ai_support_sentry_oidc\n' + OIDC_END)


def write_oidc_block(file, c):
    original = file.read_text()
    updated = replace_block(original, OIDC_BEGIN, OIDC_END, OIDC_BLOCK if c['oidc_enabled'] else '', 'OIDC')
    if re.search(r'^\s*OIDC_DOMAIN\s*=', updated, re.M):
        raise ValueError('OIDC_DOMAIN discovery is not supported; remove it from sentry.conf.py')
    if updated == original:
        return False
    file.write_text(updated)
    os.chmod(file, 0o644)
    return True


def oidc_settings(c):
    return {'client_id': c['oidc_client_id'], 'client_secret': c['oidc_client_secret'],
            'scope': c['oidc_scope'], 'authorization_endpoint': c['oidc_authorization_endpoint'],
            'token_endpoint': c['oidc_token_endpoint'], 'userinfo_endpoint': c['oidc_userinfo_endpoint'],
            'issuer': c['oidc_issuer']}


def write_oidc_settings(file, c):
    if not c['oidc_enabled']:
        existed = file.exists()
        file.unlink(missing_ok=True)
        return existed
    value = oidc_settings(c)
    if file.exists() and not file.is_symlink() and json.loads(file.read_text()) == value:
        return False
    atomic_json(file, value)
    # Read by the uid 999 Sentry process from the mounted /etc/sentry; never baked into an image.
    os.chown(file, 999, 999)
    return True


def check_managed_enhance_image():
    script = SOURCE / 'sentry/enhance-image.sh'
    if script.is_symlink() or (script.exists() and not script.read_text().startswith(ENHANCE_HEADER)):
        raise ValueError('Unmanaged sentry/enhance-image.sh; manual recovery required')


def write_image_files(c):
    # sentry/enhance-image.sh is upstream's hook for image customisation. The role owns it.
    script = SOURCE / 'sentry/enhance-image.sh'
    requirements_file = SOURCE / 'sentry/ai-support-requirements.txt'
    if script.is_symlink() or (script.exists() and not script.read_text().startswith(ENHANCE_HEADER)):
        raise ValueError('Unmanaged sentry/enhance-image.sh; manual recovery required')
    if not c['oidc_enabled']:
        script.unlink(missing_ok=True)
        requirements_file.unlink(missing_ok=True)
        return
    requirements_file.write_text(OIDC_REQUIREMENT)
    os.chmod(requirements_file, 0o644)
    script.write_text(ENHANCE_SCRIPT)
    os.chmod(script, 0o755)


def write_dockerignore():
    # Upstream Dockerfile COPY . must never bake live credentials into an image layer.
    ignore = SOURCE / 'sentry/.dockerignore'
    text = ignore.read_text() if ignore.exists() else ''
    for name in ('config.yml', OIDC_SETTINGS):
        if '\n' + name + '\n' not in '\n' + text:
            text = text.rstrip('\n') + '\n' + name + '\n' if text.strip() else name + '\n'
    if not ignore.exists() or ignore.read_text() != text:
        ignore.write_text(text)


def check_tsdb(file, entry):
    if entry['snuba_tsdb'] and re.findall(r'^SENTRY_TSDB\s*=.*$', file.read_text(), re.M) != [SNUBA_TSDB]:
        raise ValueError('Sentry ' + entry['version'] + ' requires SENTRY_TSDB = SnubaTSDB in sentry.conf.py')


def write_nginx_config(file):
    # The bundled listener is loopback-only, behind a trusted HTTPS proxy.
    # Accept only HTTP/HTTPS; missing or malformed forwarding headers use the local scheme.
    original = file.read_text()
    old_header = 'proxy_set_header X-Forwarded-Proto $scheme;'
    new_header = 'proxy_set_header X-Forwarded-Proto $ai_support_sentry_forwarded_proto;'
    block = ('\n\t# BEGIN AI SUPPORT SENTRY FORWARDED PROTO\n'
             '\tmap $http_x_forwarded_proto $ai_support_sentry_forwarded_proto {\n'
             '\t\tdefault $scheme;\n\t\thttps https;\n\t\thttp http;\n\t}\n'
             '\t# END AI SUPPORT SENTRY FORWARDED PROTO\n')
    if original.count(new_header) == 1 and original.count(block) == 1 and old_header not in original:
        return False
    if (original.count(old_header) != 1 or original.count('http {') != 1
            or 'ai_support_sentry_forwarded_proto' in original
            or 'AI SUPPORT SENTRY FORWARDED PROTO' in original):
        raise ValueError('Unrecognized Nginx configuration; manual recovery required')
    updated = original.replace('http {', 'http {' + block, 1).replace(old_header, new_header, 1)
    file.write_text(updated)
    os.chmod(file, 0o644)
    return True


def apply_settings(c, entry, run_id=None, image_files=False):
    """Write every role-managed file. run_id regenerates sentry.conf.py from the upstream example."""
    env_file = SOURCE / '.env.custom'
    env_text = (SOURCE / '.env').read_text() + '\n' + render_env(c, launchpad_secret())
    changed = not env_file.exists() or env_file.read_text() != env_text
    env_file.write_text(env_text)
    os.chmod(env_file, 0o600)
    config = SOURCE / 'sentry/config.yml'
    if not config.exists():
        shutil.copyfile(SOURCE / 'sentry/config.example.yml', config)
    old_config = config.read_text()
    write_sentry_config(config, c)
    changed = changed or old_config != config.read_text()
    python_config = SOURCE / 'sentry/sentry.conf.py'
    if run_id and python_config.exists():
        # Upgrades adopt the new upstream example; administrator edits stay in the .pre-<run> copy.
        shutil.copy2(python_config, python_config.with_name('sentry.conf.py.pre-' + run_id))
        python_config.unlink()
    if not python_config.exists():
        shutil.copyfile(SOURCE / 'sentry/sentry.conf.example.py', python_config)
        os.chmod(python_config, 0o644)
        changed = True
    changed = write_proxy_config(python_config, c) or changed
    changed = write_oidc_block(python_config, c) or changed
    check_tsdb(python_config, entry)
    changed = write_oidc_settings(SOURCE / 'sentry' / OIDC_SETTINGS, c) or changed
    changed = write_nginx_config(SOURCE / 'nginx.conf') or changed
    write_dockerignore()
    if image_files:
        write_image_files(c)
    return changed


def active():
    value = subprocess.run(['systemctl', 'show', '--property=ActiveState', '--value', UNIT],
                           text=True, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    return value.stdout.strip() in ('active', 'activating', 'deactivating')


def preflight(operation):
    previous = state()
    if active() and operation != 'stop':
        raise ValueError('Sentry installation is already active')
    # restore is the documented way out of an interrupted upgrade, so it may start while unsettled.
    if previous and not previous.get('settled', False) and operation not in ('diagnose', 'stop', 'restore'):
        raise ValueError('Sentry state unresolved; run diagnose/stop and perform manual recovery')


def check_resume(previous, c):
    if not previous:
        return
    _, entry = installed_entry(previous)
    if c.get('target_version') and c['target_version'] != entry['version']:
        raise ValueError('Sentry version change requires sentry_operation upgrade')
    if previous.get('profile') != c['profile']:
        raise ValueError('Sentry profile change is not supported')
    if previous.get('phase') not in ('prepared', 'installed', 'complete'):
        raise ValueError('Interrupted installation requires manual recovery')
    if previous.get('phase') in ('installed', 'complete') and bool(previous.get('oidc_plugin')) != c['oidc_enabled']:
        raise ValueError('The built Sentry image does not match sentry_oidc_enabled; run sentry_operation upgrade '
                         'with the current version to rebuild it')


def check_upgrade(previous, c):
    if not previous or previous.get('phase') != 'complete' or not previous.get('settled'):
        raise ValueError('Upgrade requires a settled, complete Sentry installation')
    current_index, _ = installed_entry(previous)
    target_index, target = catalog_entry(version=c['target_version'])
    upgrade_path(current_index, target_index)
    if previous.get('profile') != c['profile']:
        raise ValueError('Sentry profile change is not supported')
    return target


def check_source_clean():
    # Only the role's own nginx.conf patch may differ from upstream; anything else would block checkout.
    changes = run(['git', 'status', '--porcelain', '--untracked-files=no'], cwd=SOURCE).splitlines()
    if any(line.strip() != 'M nginx.conf' for line in changes):
        raise ValueError('Tracked Sentry source files were modified; manual recovery required')


def tag_docker_args(args, run_id):
    args = list(args)
    if args and args[0] in ('run', 'create'):
        args[1:1] = ['--label', LABEL + '=' + run_id]
    elif args and args[0] == 'compose' and 'run' in args:
        index = args.index('run') + 1
        args[index:index] = ['--label', LABEL + '=' + run_id]
    return args


@contextlib.contextmanager
def lock(wait=False):
    ROOT.mkdir(mode=0o700, parents=True, exist_ok=True)
    with (ROOT / 'lock').open('a') as file:
        try:
            fcntl.flock(file, fcntl.LOCK_EX | (0 if wait else fcntl.LOCK_NB))
        except BlockingIOError:
            raise ValueError('Sentry operation already in progress')
        yield


def job_env(run_id):
    return dict(os.environ, PATH=BIN + ':' + os.environ.get('PATH', '/usr/bin:/bin'),
                SENTRY_JOB_ID=run_id, REPORT_SELF_HOSTED_ISSUES='0',
                APPLY_AUTOMATIC_CONFIG_UPDATES='0', SKIP_USER_CREATION='1')


def compose(*args, data=None, env=None, timeout=300):
    return run([DOCKER, 'compose', '--project-name', PROJECT, '--env-file', '.env.custom', *args],
               cwd=SOURCE, data=data, env=env, timeout=timeout)


def requirements(c, entry):
    if not pathlib.Path('/run/systemd/system').exists():
        raise ValueError('A systemd Ubuntu VPS is required')
    mem = int(re.search(r'MemTotal:\s+(\d+)', pathlib.Path('/proc/meminfo').read_text())[1]) // 1024
    cpu, ram = (2, 7000) if c['profile'] == 'errors-only' else (4, 14000)
    if (os.cpu_count() or 0) < cpu or mem < ram:
        raise ValueError('Insufficient CPU or memory for selected Sentry profile')
    if shutil.disk_usage('/opt').free < 20 * 1024**3:
        raise ValueError('At least 20 GiB free disk required (production needs additional event capacity)')
    if entry['avx2'] and platform.machine().lower() in ('x86_64', 'amd64'):
        flags = set()
        for line in pathlib.Path('/proc/cpuinfo').read_text().splitlines():
            if line.startswith('flags'):
                flags.update(line.partition(':')[2].split())
        if 'avx2' not in flags:
            raise ValueError('Sentry ' + entry['version'] + ' requires a CPU with AVX2 (ClickHouse)')
    if c['proxy_mode'] == 'caddy' and not (ROOT / 'caddy-managed').exists():
        if pathlib.Path('/etc/caddy/Caddyfile').exists() or run(['ss', '-H', '-ltn', '( sport = :80 or sport = :443 )']):
            raise ValueError('Existing proxy detected; use external proxy mode')
    version = run(['/usr/bin/docker', 'compose', 'version', '--short'])
    match = re.match(r'v?(\d+)\.(\d+)\.(\d+)', version)
    if not match or tuple(map(int, match.groups())) < (2, 32, 2):
        raise ValueError('Docker Compose >= 2.32.2 required')


def verify_url(c, external=True):
    url = ('https://' + c['domain']) if external else 'http://127.0.0.1:9000'
    # Certificate validation stays enabled; reject redirects to a different origin.
    with urllib.request.urlopen(url + '/_health/', timeout=20) as response:
        if (response.status != 200 or urlsplit(response.url).netloc != urlsplit(url).netloc
                or urlsplit(response.url).scheme != urlsplit(url).scheme):
            raise ValueError('Sentry health verification failed')


def install_caddy(c):
    # Dedicated-host mode only. Never replace an existing administrator-owned Caddyfile.
    file = pathlib.Path('/etc/caddy/Caddyfile')
    owned = ROOT / 'caddy-managed'
    if not owned.exists():
        if file.exists() or run(['ss', '-H', '-ltn', '( sport = :80 or sport = :443 )']):
            raise ValueError('Existing proxy detected; use external proxy mode')
        run(['apt-get', 'update'])
        run(['apt-get', 'install', '-y', 'caddy'])
    text = '{\n email ' + c['acme_email'] + '\n}\n' + c['domain'] + ' {\n reverse_proxy 127.0.0.1:9000\n}\n'
    candidate = ROOT / 'Caddyfile'
    candidate.write_text(text)
    run(['caddy', 'validate', '--config', str(candidate), '--adapter', 'caddyfile'])
    file.write_text(text)
    os.chmod(file, 0o644)
    owned.touch(mode=0o600)
    run(['systemctl', 'enable', '--now', 'caddy'])
    run(['systemctl', 'reload', 'caddy'])


ADMIN_SCRIPT = '''import json, sys
from sentry.users.models.user import User
from sentry.runner.commands.createuser import createuser
d = json.load(sys.stdin)
u = User.objects.filter(username=d['email']).first()
if u is not None:
    if not (u.is_active and u.is_superuser and u.is_staff):
        raise RuntimeError('Existing account is not an active administrator')
else:
    createuser.main(['--email', d['email'], '--password', d['password'], '--superuser', '--no-input'], standalone_mode=False)
'''

PLUGIN_PROBE = '''import importlib.metadata as m, sys
try:
    sys.stdout.write("\\nAI_SUPPORT_OIDC=" + m.version("sentry-auth-oidc") + "\\n")
except m.PackageNotFoundError:
    sys.stdout.write("\\nAI_SUPPORT_OIDC=\\n")
'''


def verify_plugin(expected, env):
    # The built image, not the requested setting, decides whether the plugin is importable.
    output = compose('run', '--rm', '-T', 'web', 'exec', '-c', PLUGIN_PROBE, env=env, timeout=600)
    found = re.findall(r'^AI_SUPPORT_OIDC=([0-9.]*)$', output, re.M)
    if len(found) != 1 or found[0] != (OIDC_VERSION if expected else ''):
        raise ValueError('The built Sentry image does not match the requested OIDC plugin setting')


def finish(c, current, env, *, recreate=False, admin=False, publication=None):
    compose('up', '-d', *(['--force-recreate'] if recreate else []), '--wait', '--wait-timeout', '300',
            env=env, timeout=360)
    if admin:
        compose('run', '--rm', '-T', 'web', 'exec', '-c', ADMIN_SCRIPT,
                data=json.dumps({'email': c['admin_email'], 'password': c['admin_password']}), env=env)
    verify_plugin(bool(current.get('oidc_plugin')), env)
    verify_url(c, external=False)
    if c.get('proxy_mode') == 'caddy':
        install_caddy(c)
        for attempt in range(12):
            try:
                verify_url(c)
                break
            except Exception:
                if attempt == 11:
                    raise
                time.sleep(5)
    # completed_run distinguishes this execution's success from a state it merely left untouched.
    current.update(phase='complete', settled=True, completed_run=current['run_id'],
                   publication=publication or ('verified' if c.get('proxy_mode') == 'caddy' else 'pending'))
    for key in ('error_code', 'error'):
        current.pop(key, None)
    save_state(current)


def install(run_id, c, previous, current, env):
    if not SOURCE.exists():
        # Do not adopt existing upstream volumes or published services.
        volumes = run(['/usr/bin/docker', 'volume', 'ls', '--format', '{{.Name}}'])
        if any(name.startswith('sentry-') or name.startswith(PROJECT) for name in volumes.splitlines()):
            raise ValueError('Existing Sentry volumes detected; importing installations is unsupported')
        if run(['ss', '-H', '-ltn', 'sport = :9000']):
            raise ValueError('Port 9000 is already in use')
        run(['git', 'clone', '--no-checkout', UPSTREAM, str(SOURCE)], public_files=True)
        os.chmod(SOURCE, 0o700)
        run(['git', 'checkout', '--detach', current['commit']], cwd=SOURCE, public_files=True)
        current['phase'] = 'prepared'
        save_state(current)
    elif not previous:
        raise ValueError('Unmanaged Sentry installation; refusing overwrite')
    if run(['git', 'rev-parse', 'HEAD'], cwd=SOURCE) != current['commit']:
        raise ValueError('Sentry source commit mismatch')
    _, entry = installed_entry(current)
    building = current.get('phase') == 'prepared'
    # Never git reset: preserve existing instance configuration and keys.
    config_changed = apply_settings(c, entry, image_files=building)
    if building:
        current['phase'] = 'installing'
        save_state(current)
        run(['bash', './install.sh', *INSTALL_FLAGS], cwd=SOURCE, env=env,
            timeout=INSTALLER_TIMEOUT['install'], public_files=True)
        current.update(phase='installed', oidc_plugin=c['oidc_enabled'])
        save_state(current)
    finish(c, current, env, recreate=previous.get('phase') == 'complete' and config_changed, admin=True)


def fetch_release(entry):
    # Fetch before any downtime; the tag must resolve to the pinned commit.
    commit = entry['commit']
    present = subprocess.run(['git', 'cat-file', '-e', commit + '^{commit}'], cwd=SOURCE,
                             stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL).returncode == 0
    if not present:
        tag = 'refs/tags/' + entry['version']
        run(['git', 'fetch', '--no-tags', UPSTREAM, '+' + tag + ':' + tag], cwd=SOURCE, timeout=600,
            public_files=True)
        if run(['git', 'rev-parse', '--verify', tag + '^{commit}'], cwd=SOURCE) != commit:
            raise ValueError('Upstream tag ' + entry['version'] + ' does not match the pinned commit')


def checkout(entry):
    # The role patches nginx.conf; restore the tracked upstream file before switching commits.
    run(['git', 'checkout', '--', 'nginx.conf'], cwd=SOURCE, public_files=True)
    run(['git', 'checkout', '--detach', entry['commit']], cwd=SOURCE, public_files=True)
    if run(['git', 'rev-parse', 'HEAD'], cwd=SOURCE) != entry['commit']:
        raise ValueError('Sentry source commit mismatch')


def project_volumes():
    names = run(['/usr/bin/docker', 'volume', 'ls', '--format', '{{.Name}}']).splitlines()
    if INTERRUPTED_POSTGRES_UPGRADE in names:
        raise ValueError('Volume sentry-postgres-new from an interrupted PostgreSQL upgrade exists; manual recovery required')
    selected = sorted(name for name in names if name in EXTERNAL_VOLUMES or name.startswith(PROJECT + '_'))
    if any(name not in selected for name in EXTERNAL_VOLUMES) or not all(VOLUME_NAME.fullmatch(n) for n in selected):
        raise ValueError('Sentry volumes are missing or unexpected; manual recovery required')
    return selected


def volume_size(name):
    mount = run(['/usr/bin/docker', 'volume', 'inspect', '--format', '{{.Mountpoint}}', name])

    def fail(error):
        raise error

    def fail_unless_vanished(error):
        # Running services delete files while we walk; this is an estimate, not an inventory.
        if not isinstance(error, FileNotFoundError):
            raise error

    total = 0
    for directory, directories, files in os.walk(mount, onerror=fail_unless_vanished):
        for item in directories + files:
            with contextlib.suppress(FileNotFoundError):
                total += os.lstat(os.path.join(directory, item)).st_size
    return total


class TimeBudgetError(ValueError):
    pass


def check_time_budget(total_bytes, operation):
    # Refuse before stopping anything when the archives cannot fit next to install.sh in the unit limit.
    needed = (total_bytes / ARCHIVE_BYTES_PER_SECOND + STOP_BUDGET + INSTALLER_TIMEOUT[operation]
              + AFTER_INSTALLER)
    if needed > RUNTIME_MAX[operation]:
        raise TimeBudgetError('Sentry volumes are too large to archive within the supervised time limit '
                              '(about 34 GiB at the assumed 50 MiB/s)')


def backup_space(volumes):
    BACKUPS.mkdir(mode=0o700, parents=True, exist_ok=True)
    os.chmod(BACKUPS, 0o700)
    total = sum(volume_size(name) for name in volumes)
    if shutil.disk_usage(BACKUPS).free < int(total * 1.2) + BACKUP_MARGIN:
        raise ValueError('Insufficient free disk for the pre-upgrade backup (volumes x 1.2 + 20 GiB)')
    check_time_budget(total, 'upgrade')


def helper_image():
    try:
        image = run(['/usr/bin/docker', 'image', 'inspect', '--format', '{{.Id}}', HELPER_IMAGE])
    except RuntimeError:
        image = ''
    if not re.fullmatch(r'sha256:[a-f0-9]{64}', image):
        raise ValueError('Local busybox image required for backups was not found')
    return image


def helper(image, volume, *command, read_only=False, interactive=False):
    return [DOCKER, 'run', '--rm', *(['-i'] if interactive else []), '--pull', 'never', '--network', 'none',
            '--log-driver', 'none', '-v', volume + ':/volume' + (':ro' if read_only else ''), image, *command]


def sha256_file(path):
    digest = hashlib.sha256()
    with open(path, 'rb') as source:
        for chunk in iter(lambda: source.read(1024 * 1024), b''):
            digest.update(chunk)
    return digest.hexdigest()


def private_open(path):
    return open(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600), 'wb')


def copy_private(source, target):
    if source.is_symlink() or not source.is_file():
        raise ValueError('Refusing to back up a non-regular Sentry file')
    target.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    with open(source, 'rb') as reader, private_open(target) as writer:
        shutil.copyfileobj(reader, writer)
        writer.flush()
        os.fsync(writer.fileno())
    info = source.stat()
    return {'size': target.stat().st_size, 'sha256': sha256_file(target), 'mode': info.st_mode & 0o7777,
            'uid': info.st_uid, 'gid': info.st_gid}


def stop_stack(env):
    # Keep containers (stop, not down): upstream install.sh inspects the old ClickHouse container.
    compose('stop', '--timeout', '120', env=env, timeout=900)
    if run(['/usr/bin/docker', 'ps', '-q', '--filter', 'label=' + PROJECT_LABEL]):
        raise ValueError('Sentry containers are still running; refusing an inconsistent backup')


def backup(run_id, current, volumes, env):
    target = BACKUPS / run_id
    if target.exists() or target.is_symlink():
        # Execution ids are unique; never overwrite a backup that might be the only good one.
        raise ValueError('A backup with this execution id already exists')
    target.mkdir(mode=0o700, parents=True)
    image = helper_image()
    entries = []
    for name in volumes:
        file = target / 'volumes' / (name + '.tar')
        file.parent.mkdir(mode=0o700, exist_ok=True)
        with private_open(file) as output:
            stream(helper(image, name, 'tar', '-C', '/volume', '-cf', '-', '.', read_only=True), stdout=output, env=env)
            output.flush()
            os.fsync(output.fileno())
        entries.append({'name': name, 'file': 'volumes/' + name + '.tar', 'size': file.stat().st_size,
                        'sha256': sha256_file(file)})
    files = []
    for relative in BACKUP_FILES:
        if (SOURCE / relative).exists() or (SOURCE / relative).is_symlink():
            files.append(dict(copy_private(SOURCE / relative, target / 'files' / relative), path=relative))
    state_files = []
    for name in BACKUP_STATE_FILES:
        if (ROOT / name).exists() or (ROOT / name).is_symlink():
            state_files.append(dict(copy_private(ROOT / name, target / 'state' / name), path=name))
    manifest = {'format': 1, 'run_id': run_id, 'created_at': time.time(), 'version': current['version'],
                'commit': current['commit'], 'profile': current.get('profile'),
                'publication': current.get('publication'), 'oidc_plugin': bool(current.get('oidc_plugin')),
                'helper_image': image, 'volumes': entries, 'files': files, 'state_files': state_files}
    for directory in [target / name for name in ('volumes', 'files', 'state') if (target / name).is_dir()]:
        for child in [d for d, _, _ in os.walk(directory)]:
            fsync_directory(pathlib.Path(child))
    fsync_directory(target)
    fsync_directory(BACKUPS)
    # Written last: a backup without a manifest is incomplete and is never restored.
    atomic_json(target / 'manifest.json', manifest)
    # Re-read every artifact before older backups are pruned or anything is changed.
    try:
        return verify_backup(run_id)
    except Exception:
        shutil.rmtree(target, ignore_errors=True)
        raise


def prune_backups(keep):
    complete = []
    for child in BACKUPS.iterdir():
        if child.is_symlink() or not child.is_dir() or not RUN_ID.fullmatch(child.name):
            continue
        manifest = child / 'manifest.json'
        if not manifest.exists():
            if child.name != keep:
                shutil.rmtree(child)
            continue
        try:
            created = json.loads(manifest.read_text()).get('created_at')
        except (OSError, ValueError, AttributeError):
            created = None
        if type(created) not in (int, float) or not math.isfinite(created):
            # Unreadable manifests are kept for the operator; they never count as one of the newest.
            continue
        complete.append((created, child.name))
    for _, name in sorted(complete, reverse=True)[KEEP_BACKUPS:]:
        if name != keep:
            shutil.rmtree(BACKUPS / name)


def verify_backup(backup_id):
    if not RUN_ID.fullmatch(backup_id or ''):
        raise ValueError('Invalid backup id')
    target = BACKUPS / backup_id
    manifest_file = target / 'manifest.json'
    if target.is_symlink() or not manifest_file.is_file():
        raise ValueError('Backup not found or incomplete')
    manifest = json.loads(manifest_file.read_text())
    if not isinstance(manifest, dict) or manifest.get('run_id') != backup_id:
        raise ValueError('Backup manifest does not belong to this backup')
    catalog_entry(commit=manifest.get('commit'))
    if manifest.get('format') != 1 or manifest.get('profile') not in ('errors-only', 'feature-complete'):
        raise ValueError('Unsupported backup manifest')
    names = [volume.get('name') for volume in manifest.get('volumes', [])]
    if (any(name not in names for name in EXTERNAL_VOLUMES) or len(set(names)) != len(names) or not all(
            isinstance(n, str) and VOLUME_NAME.fullmatch(n) and (n in EXTERNAL_VOLUMES or n.startswith(PROJECT + '_'))
            for n in names)):
        raise ValueError('Backup manifest volumes are invalid')
    artifacts = [(volume, 'volumes/' + volume['name'] + '.tar') for volume in manifest['volumes']]
    for item in manifest.get('files', []):
        if item.get('path') not in BACKUP_FILES:
            raise ValueError('Backup manifest files are invalid')
        artifacts.append((item, 'files/' + item['path']))
    for item in manifest.get('state_files', []):
        if item.get('path') not in BACKUP_STATE_FILES:
            raise ValueError('Backup manifest files are invalid')
        artifacts.append((item, 'state/' + item['path']))
    for item in manifest.get('files', []) + manifest.get('state_files', []):
        if (any(type(item.get(key)) is not int or item[key] < 0 for key in ('uid', 'gid', 'mode'))
                or item['mode'] & ~0o777):
            raise ValueError('Backup manifest files are invalid')
    if type(manifest.get('oidc_plugin')) is not bool or manifest.get('publication') not in ('pending', 'verified', None):
        raise ValueError('Unsupported backup manifest')
    for item, relative in artifacts:
        file = target / relative
        if (file.is_symlink() or not file.is_file() or file.stat().st_size != item.get('size')
                or sha256_file(file) != item.get('sha256')):
            raise ValueError('Backup integrity check failed')
    return manifest


def restore_helper_image(manifest):
    image = manifest.get('helper_image')
    if isinstance(image, str) and re.fullmatch(r'sha256:[a-f0-9]{64}', image):
        with contextlib.suppress(RuntimeError):
            run(['/usr/bin/docker', 'image', 'inspect', '--format', '{{.Id}}', image])
            return image
    return helper_image()


def remove_project_containers():
    ids = run(['/usr/bin/docker', 'ps', '-aq', '--filter', 'label=' + PROJECT_LABEL]).split()
    if ids:
        run(['/usr/bin/docker', 'stop', '--time', '120', *ids], timeout=900)
        run(['/usr/bin/docker', 'rm', *ids], timeout=300)


def restore_volumes(manifest, image, env):
    target = BACKUPS / manifest['run_id']
    existing = run(['/usr/bin/docker', 'volume', 'ls', '--format', '{{.Name}}']).splitlines()
    if INTERRUPTED_POSTGRES_UPGRADE in existing:
        # Left by an interrupted PostgreSQL 14 -> 18 upgrade; the backup holds the authoritative data.
        run(['/usr/bin/docker', 'volume', 'rm', INTERRUPTED_POSTGRES_UPGRADE])
    for volume in manifest['volumes']:
        name = volume['name']
        if name not in existing:
            labels = [] if name in EXTERNAL_VOLUMES else [
                '--label', PROJECT_LABEL, '--label', 'com.docker.compose.volume=' + name[len(PROJECT) + 1:]]
            run(['/usr/bin/docker', 'volume', 'create', *labels, name])
        stream(helper(image, name, 'sh', '-c', 'rm -rf /volume/* /volume/.[!.]* /volume/..?*'), env=env)
        with open(target / 'volumes' / (name + '.tar'), 'rb') as archive:
            stream(helper(image, name, 'tar', '--numeric-owner', '-xpf', '-', '-C', '/volume', interactive=True),
                   stdin=archive, env=env)


def restore_file(source, destination, item):
    destination.parent.mkdir(parents=True, exist_ok=True)
    if destination.is_symlink():
        destination.unlink()
    temporary = destination.with_name(destination.name + '.restore')
    temporary.unlink(missing_ok=True)
    with open(source, 'rb') as reader, private_open(temporary) as writer:
        shutil.copyfileobj(reader, writer)
        writer.flush()
        os.fsync(writer.fileno())
    os.chown(temporary, item['uid'], item['gid'])
    os.chmod(temporary, item['mode'])
    os.replace(temporary, destination)
    fsync_directory(destination.parent)


def restore_files(manifest):
    target = BACKUPS / manifest['run_id']
    saved = {item['path']: item for item in manifest.get('files', [])}
    for relative in MANAGED_IMAGE_FILES:
        if relative not in saved:
            (SOURCE / relative).unlink(missing_ok=True)
    for relative, item in saved.items():
        restore_file(target / 'files' / relative, SOURCE / relative, item)
    for item in manifest.get('state_files', []):
        if item['path'] != 'state.json':
            restore_file(target / 'state' / item['path'], ROOT / item['path'], item)


def check_upgrade_files(c, entry, workdir):
    """Apply the role's edits to the target version's upstream files before anything stops.

    Deterministic configuration failures must surface while the upgrade can still be retried.
    """
    check_managed_enhance_image()
    if workdir.exists():
        shutil.rmtree(workdir)
    workdir.mkdir(mode=0o700, parents=True)
    try:
        for name, path in (('sentry.conf.py', 'sentry/sentry.conf.example.py'), ('nginx.conf', 'nginx.conf')):
            (workdir / name).write_text(run(['git', 'show', entry['commit'] + ':' + path], cwd=SOURCE))
        write_proxy_config(workdir / 'sentry.conf.py', c)
        write_oidc_block(workdir / 'sentry.conf.py', c)
        check_tsdb(workdir / 'sentry.conf.py', entry)
        write_nginx_config(workdir / 'nginx.conf')
    finally:
        shutil.rmtree(workdir, ignore_errors=True)


def upgrade(run_id, c, current, env, deadline=None):
    _, source_entry = installed_entry(current)
    _, target = catalog_entry(version=c['target_version'])
    if run(['git', 'rev-parse', 'HEAD'], cwd=SOURCE) != source_entry['commit']:
        raise ValueError('Sentry source commit mismatch')
    # backing-up is safe to retry: nothing has changed except stopped containers.
    current.update(phase='backing-up', version=source_entry['version'], previous_version=source_entry['version'],
                   previous_commit=source_entry['commit'], target_version=target['version'], backup_id=run_id)
    save_state(current)
    fetch_release(target)
    check_upgrade_files(c, target, ROOT / 'upgrade-check')
    volumes = project_volumes()
    backup_space(volumes)
    stop_stack(env)
    backup(run_id, current, volumes, env)
    prune_backups(run_id)
    # The unit's RuntimeMaxSec must still cover install.sh and the start-up checks; otherwise stop
    # here, where retrying is safe, instead of being killed during migrations.
    if deadline is not None and deadline - time.monotonic() < INSTALLER_TIMEOUT['upgrade'] + AFTER_INSTALLER:
        raise ValueError('The backup left too little time for the upgrade; rerun the upgrade')
    # upgrading is never retried automatically, like installing: migrations may be half applied.
    current['phase'] = 'upgrading'
    save_state(current)
    checkout(target)
    apply_settings(c, target, run_id=run_id, image_files=True)
    run(['bash', './install.sh', *INSTALL_FLAGS], cwd=SOURCE, env=env,
        timeout=INSTALLER_TIMEOUT['upgrade'], public_files=True)
    current.update(phase='installed', commit=target['commit'], version=target['version'],
                   oidc_plugin=c['oidc_enabled'])
    save_state(current)
    finish(c, current, env, publication=current.get('publication'))


def restore(manifest, image, current, env):
    _, entry = catalog_entry(commit=manifest['commit'])
    # Network access happens before anything is removed.
    fetch_release(entry)
    current.update(phase='restoring', settled=False, backup_id=manifest['run_id'], target_version=entry['version'])
    save_state(current)
    remove_project_containers()
    restore_volumes(manifest, image, env)
    checkout(entry)
    restore_files(manifest)
    run(['bash', './install.sh', *INSTALL_FLAGS], cwd=SOURCE, env=env,
        timeout=INSTALLER_TIMEOUT['restore'], public_files=True)
    current.update(phase='installed', commit=entry['commit'], version=entry['version'],
                   profile=manifest['profile'], oidc_plugin=manifest['oidc_plugin'])
    save_state(current)
    # The Caddyfile depends only on the domain, which a restore does not change: verify locally.
    finish({}, current, env, publication=manifest.get('publication'))


def worker(run_id, operation='install', backup_id=None):
    if not RUN_ID.fullmatch(run_id or '') or operation not in OPERATIONS:
        raise ValueError('Invalid execution id or operation')
    deadline = time.monotonic() + RUNTIME_MAX[operation]
    with lock(wait=True):
        previous = state()
        env = job_env(run_id)
        c = None
        if operation != 'restore':
            c = json.loads(run_input(run_id).read_text())
            validate_config(c, operation)
        # restore keeps the previous safety state until it starts changing the host.
        current = dict(previous, run_id=run_id, operation=operation,
                       settled=bool(previous.get('settled')) if operation == 'restore' else False)
        if operation == 'install':
            check_resume(previous, c)
            if previous.get('commit'):
                _, entry = installed_entry(previous)
            else:
                _, entry = catalog_entry(version=c.get('target_version') or VERSION)
            requirements(c, entry)
            current.update(commit=entry['commit'], version=entry['version'], profile=c['profile'])
        elif operation == 'upgrade':
            requirements(c, check_upgrade(dict(previous, settled=True), c))
            check_source_clean()
        save_state(current)
        mutated = operation != 'restore'
        try:
            if operation == 'install':
                install(run_id, c, previous, current, env)
            elif operation == 'upgrade':
                upgrade(run_id, c, current, env, deadline=deadline)
            else:
                manifest = verify_backup(backup_id)
                image = restore_helper_image(manifest)
                check_time_budget(sum(volume['size'] for volume in manifest['volumes']), 'restore')
                mutated = True
                restore(manifest, image, current, env)
        except Exception:
            if not mutated:
                # The run was rejected before anything changed: keep the previous safety state.
                if isinstance(sys.exc_info()[1], TimeBudgetError):
                    current.update(error_code='time_budget_exceeded', error='Restore exceeds the time limit; nothing was changed')
                else:
                    current.update(error_code='backup_invalid', error='Backup verification failed; nothing was changed')
            else:
                # Preserve the last durable phase. Never mark interrupted migrations retryable.
                current.update(settled=False, error_code=ERROR_CODES.get(current.get('phase'), 'install_failed'),
                               error='Operation failed; diagnose before retrying')
            save_state(current)
            if current.get('phase') == 'backing-up':
                # An incomplete backup only consumes the disk the restarted services need.
                if not (BACKUPS / run_id / 'manifest.json').exists():
                    shutil.rmtree(BACKUPS / run_id, ignore_errors=True)
                # Nothing was changed yet: bring the old version back while leaving the state unsettled.
                with contextlib.suppress(Exception):
                    compose('up', '-d', '--wait', '--wait-timeout', '300', env=env, timeout=360)
            raise
        finally:
            # Installation secrets (administrator password, OIDC secret) are not kept after this attempt.
            run_input(run_id).unlink(missing_ok=True)


def containers(run_id):
    return run(['/usr/bin/docker', 'ps', '-q', '--filter', 'label=' + LABEL + '=' + run_id]).splitlines()


def cleanup(run_id):
    previous = state()
    if previous.get('run_id') != run_id:
        raise ValueError('Refusing cleanup of another execution')
    for container in containers(run_id):
        run(['/usr/bin/docker', 'stop', '--time', '60', container], timeout=70)
    time.sleep(1)
    if containers(run_id):
        raise ValueError('Remote termination unconfirmed')
    run_input(run_id).unlink(missing_ok=True)
    previous = state()
    if not previous.get('settled'):
        previous['stop_state'] = 'confirmed'
        save_state(previous)


def stop(run_id):
    previous = state()
    if previous.get('run_id') != run_id:
        raise ValueError('Refusing to stop another execution')
    run(['systemctl', 'stop', UNIT], timeout=310)
    for container in containers(run_id):
        run(['/usr/bin/docker', 'stop', '--time', '60', container], timeout=70)
    if active() or containers(run_id):
        raise ValueError('Remote termination unconfirmed')
    previous = state()
    # Stopped does not imply the database is safe to migrate again.
    previous['stop_state'] = 'confirmed'
    previous['settled'] = previous.get('phase') == 'complete'
    save_state(previous)
    return previous


def public_state():
    current = state()
    if not current:
        # A failed attempt may copy the supervisor before start creates state.
        # Missing state on an existing installation is not proof of safety.
        return {'phase': 'unmanaged' if SOURCE.exists() else 'absent',
                'settled': not SOURCE.exists() and not active()}
    value = {key: current[key] for key in ('run_id', 'phase', 'settled', 'publication', 'stop_state', 'operation',
                                           'version', 'error_code', 'backup_id', 'completed_run')
             if key in current}
    if 'version' not in value:
        with contextlib.suppress(ValueError):
            value['version'] = installed_entry(current)[1]['version']
    return value


def check_restore(previous, backup_id):
    if not RUN_ID.fullmatch(backup_id or ''):
        raise ValueError('Invalid backup id')
    if previous.get('phase') not in ('complete', 'installed', 'backing-up', 'upgrading', 'restoring'):
        raise ValueError('Restore requires an installation that reached the upgrade stage')
    if previous.get('run_id') and containers(previous['run_id']):
        raise ValueError('Installer containers are still running; stop them first')
    if not (BACKUPS / backup_id / 'manifest.json').is_file():
        raise ValueError('Backup not found or incomplete')


def start(run_id, operation, backup_id=None):
    if not RUN_ID.fullmatch(run_id) or operation not in OPERATIONS:
        raise ValueError('Invalid execution id or operation')
    queued = False
    try:
        with lock():
            preflight(operation)
            queue(run_id, operation, backup_id)
            queued = True
    finally:
        # A queued run reads its own copy; whatever remains here belongs to no worker (rejected or
        # restore), so the administrator password and OIDC secret never stay behind.
        (ROOT / 'config.json').unlink(missing_ok=True)
        if not queued:
            run_input(run_id).unlink(missing_ok=True)


def queue(run_id, operation, backup_id):
    """Validate a run under the caller's lock, record it and queue the supervised unit."""
    previous = state()
    current = dict(previous, run_id=run_id, operation=operation, settled=False)
    if operation == 'restore':
        check_restore(previous, backup_id)
        # Nothing changes until the worker has verified the backup.
        current['settled'] = bool(previous.get('settled'))
    else:
        config = json.loads((ROOT / 'config.json').read_text())
        validate_config(config, operation)
        if operation == 'install':
            check_resume(previous, config)
            if SOURCE.exists() and not previous:
                raise ValueError('Unmanaged Sentry installation; refusing overwrite')
            _, entry = (installed_entry(previous) if previous.get('commit')
                        else catalog_entry(version=config.get('target_version') or VERSION))
            current.update(phase=previous.get('phase', 'prepared'), commit=entry['commit'],
                           version=entry['version'], profile=config['profile'])
        else:
            entry = check_upgrade(previous, config)
            check_source_clean()
            check_managed_enhance_image()
            backup_space(project_volumes())
            helper_image()
        requirements(config, entry)
    # Termination proof and failure details belong to an execution, never to its successor.
    for key in ('stop_state', 'error_code', 'error', 'completed_run'):
        current.pop(key, None)
    save_state(current)
    if operation != 'restore':
        os.replace(ROOT / 'config.json', run_input(run_id))
    arguments = run_id + ' ' + operation + (' ' + backup_id if operation == 'restore' else '')
    unit = ('[Unit]\nDescription=AI Support Sentry installer\nAfter=docker.service network-online.target\n'
            '[Service]\nType=exec\nRestart=no\nRuntimeMaxSec=' + str(RUNTIME_MAX[operation]) + '\n'
            'TimeoutStopSec=300\nKillMode=control-group\nUMask=0077\nStandardOutput=null\nStandardError=null\n'
            'ExecStart=/usr/bin/python3 ' + SCRIPT + ' worker ' + arguments + '\n'
            'ExecStopPost=/usr/bin/python3 ' + SCRIPT + ' cleanup ' + run_id + '\n')
    pathlib.Path('/etc/systemd/system/' + UNIT).write_text(unit)
    run(['systemctl', 'daemon-reload'])
    # Queue while holding the lock; worker obtains it after start exits.
    run(['systemctl', 'start', '--no-block', UNIT])


def diagnose():
    if active():
        raise ValueError('Installer is still active; stop it first')
    current = state()
    if not current and SOURCE.exists():
        raise ValueError('Sentry source exists without state; manual recovery required')
    if current.get('run_id') and containers(current['run_id']):
        raise ValueError('Installer containers are still running; stop them first')
    phase = current.get('phase')
    if phase == 'complete':
        # Do not require or load administrator/SMTP credentials for diagnosis.
        verify_url({}, external=False)
    elif phase in ('prepared', 'installed', 'backing-up'):
        if not (phase == 'prepared' and not SOURCE.exists()) and run(
                ['git', 'rev-parse', 'HEAD'], cwd=SOURCE) != installed_entry(current)[1]['commit']:
            raise ValueError('Source verification failed; manual recovery required')
        if phase == 'backing-up':
            # Only containers were stopped and the old version is still checked out: start it again.
            compose('up', '-d', '--wait', '--wait-timeout', '300', env=job_env(current['run_id']), timeout=360)
            verify_url({}, external=False)
            current['phase'] = 'complete'
        # prepared precedes migrations; installed is written only after install.sh exits zero.
    elif phase == 'upgrading':
        raise ValueError('Interrupted upgrade requires restore: run sentry_operation restore with '
                         'sentry_restore_backup ' + str(current.get('backup_id', '')) + ' (see the restore procedure)')
    elif phase == 'restoring':
        raise ValueError('Interrupted restore; run sentry_operation restore again with sentry_restore_backup '
                         + str(current.get('backup_id', '')))
    elif current:
        raise ValueError('Interrupted installation requires manual recovery; no automatic migration retry')
    if current:
        current['settled'] = True
        save_state(current)


def main(args):
    operation = args[0]
    if operation == 'docker':
        run_id = os.environ.get('SENTRY_JOB_ID', '')
        if not RUN_ID.fullmatch(run_id):
            raise ValueError('Missing installer execution id')
        os.execv('/usr/bin/docker', ['/usr/bin/docker', *tag_docker_args(args[1:], run_id)])
        return
    if operation == 'worker':
        worker(args[1], *(args[2:4]))
    elif operation == 'cleanup':
        cleanup(args[1])
    elif operation == 'preflight':
        preflight(args[1])
    elif operation == 'start':
        start(args[1], args[2] if len(args) > 2 else 'install', args[3] if len(args) > 3 else None)
    elif operation == 'status':
        print(json.dumps(dict(public_state(), active=active())))
        return
    elif operation == 'stop':
        target = args[1] if len(args) > 1 else state().get('run_id')
        if target:
            stop(target)
    elif operation == 'diagnose':
        diagnose()
    elif operation == 'verify':
        preflight('verify')
        c = json.loads((SOURCE / 'sentry/config.yml').read_text())
        domain = c['system.url-prefix'].removeprefix('https://')
        if not FQDN.fullmatch(domain):
            raise ValueError('Invalid installed public URL')
        verify_url({'domain': domain})
        current = state()
        current['publication'] = 'verified'
        save_state(current)
    else:
        raise ValueError('Unknown operation')
    print(json.dumps(public_state()))


if __name__ == '__main__':
    try:
        main(sys.argv[1:])
    except Exception as error:
        # Our validation errors contain field names, never configuration values.
        print(str(error) if isinstance(error, ValueError) else 'Sentry operation failed; inspect protected host state', file=sys.stderr)
        sys.exit(1)
