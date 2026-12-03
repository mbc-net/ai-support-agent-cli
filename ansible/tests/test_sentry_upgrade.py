"""Unit tests for the Sentry supervisor's version catalog, upgrade, backup/restore and OIDC support.

Run: python3 ansible/tests/test_sentry_upgrade.py -v
Host side effects (Docker, git, systemd) are replaced with fakes; files live in a temporary directory.
"""
import contextlib
import importlib.util
import json
import pathlib
import shutil
import tempfile
import unittest
from unittest.mock import ANY, MagicMock, patch

SOURCE = pathlib.Path(__file__).parents[1] / 'roles/sentry/files/sentry_setup.py'
spec = importlib.util.spec_from_file_location('sentry_setup_upgrade', SOURCE)
sentry = importlib.util.module_from_spec(spec)
spec.loader.exec_module(sentry)

OLD = sentry.CATALOG[0]
NEW = sentry.CATALOG[-1]
TSDB_2611 = 'SENTRY_TSDB = "sentry.tsdb.snuba.SnubaTSDB"\n'
TSDB_269 = 'SENTRY_TSDB = "sentry.tsdb.redissnuba.RedisSnubaTSDB"\n'
COGNITO = 'https://mbc-sso.auth.ap-northeast-1.amazoncognito.com'
OIDC = dict(oidc_enabled=True, oidc_client_id='abcdefghijklmnopqrstuvwxyz',
            oidc_client_secret='s3cr3t-$(touch /tmp/x)-"quoted"',
            oidc_authorization_endpoint=COGNITO + '/oauth2/authorize',
            oidc_token_endpoint=COGNITO + '/oauth2/token',
            oidc_userinfo_endpoint=COGNITO + '/oauth2/userInfo',
            oidc_issuer='https://cognito-idp.ap-northeast-1.amazonaws.com/ap-northeast-1_AbCdEf123')
HELPER = 'sha256:' + 'a' * 64


def config(**values):
    value = dict(profile='errors-only', domain='sentry.example.com', proxy_mode='external',
                 admin_email='admin@example.com', admin_password='a password with $() and "quotes"',
                 retention_days=30, acme_email='', smtp_host='', smtp_port=587, smtp_user='', smtp_password='',
                 smtp_tls=True, mail_from='', target_version='', oidc_enabled=False, oidc_client_id='',
                 oidc_client_secret='', oidc_authorization_endpoint='', oidc_token_endpoint='',
                 oidc_userinfo_endpoint='', oidc_issuer='', oidc_scope='openid email profile')
    value.update(values)
    return value


class HostTest(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        base = pathlib.Path(self.directory.name)
        self.root, self.source, self.backups = base / 'state', base / 'source', base / 'backups'
        self.root.mkdir()
        for name, value in [('ROOT', self.root), ('SOURCE', self.source), ('BACKUPS', self.backups)]:
            patcher = patch.object(sentry, name, value)
            patcher.start()
            self.addCleanup(patcher.stop)

    def make_source(self, tsdb=TSDB_2611):
        (self.source / 'sentry').mkdir(parents=True, exist_ok=True)
        (self.source / '.env').write_text('SENTRY_IMAGE=ghcr.io/getsentry/sentry:26.11.0\n')
        (self.source / 'sentry/config.example.yml').write_text('system.secret-key: "!!changeme!!"\n')
        (self.source / 'sentry/sentry.conf.example.py').write_text('SENTRY_OPTIONS = {}\n' + tsdb)
        (self.source / 'nginx.conf').write_text('http {\n    proxy_set_header X-Forwarded-Proto $scheme;\n}\n')

    def complete_state(self, **values):
        value = dict(run_id='old', phase='complete', settled=True, commit=OLD['commit'], profile='errors-only',
                     publication='verified')
        value.update(values)
        return value

    def make_backup(self, run_id='run-1', created=1000.0, **values):
        self.make_source()
        (self.source / '.env.custom').write_text('COMPOSE_PROJECT_NAME=ai-support-sentry\n')
        (self.source / 'sentry/config.yml').write_text('{"system.secret-key": "k"}')
        (self.root / 'launchpad-secret.json').write_text('{"secret": "x"}')
        (self.root / 'config.json').write_text('{"admin_password": "never backed up"}')
        names = sorted(sentry.EXTERNAL_VOLUMES + ('ai-support-sentry_sentry-vroom',))

        def fake_stream(args, stdin=None, stdout=None, timeout=None, env=None):
            self.assertEqual(args[args.index('--pull') + 1], 'never')
            self.assertEqual(args[args.index('--network') + 1], 'none')
            volume = args[args.index('-v') + 1]
            self.assertTrue(volume.endswith(':/volume:ro'))
            stdout.write(('archive of ' + volume).encode())

        current = dict(version=OLD['version'], commit=OLD['commit'], profile='errors-only', publication='verified')
        current.update(values)
        with patch.object(sentry, 'helper_image', return_value=HELPER), \
                patch.object(sentry, 'stream', side_effect=fake_stream), \
                patch.object(sentry.time, 'time', return_value=created):
            return sentry.backup(run_id, current, names, {'SENTRY_JOB_ID': run_id})


class CatalogTest(HostTest):
    def test_catalog_is_ordered_and_commit_pinned(self):
        self.assertEqual([(e['version'], e['commit']) for e in sentry.CATALOG], [
            ('26.9.0', '667094ad0b11bb27e6380fc757754c66516b59b4'),
            ('26.10.0', '5f84986651b3c4af1910e1af731d0132f5c7043d'),
            ('26.10.1', '192a826421decd7f8ce6673bb9a299737d0d6916'),
            ('26.11.0', 'ed4000de385bcd8393f588b28bd320d512b2f165')])
        self.assertEqual((sentry.VERSION, sentry.COMMIT), (NEW['version'], NEW['commit']))
        self.assertTrue(NEW['avx2'] and NEW['snuba_tsdb'])
        self.assertFalse(any(entry['hard_stop'] for entry in sentry.CATALOG))

    def test_upgrade_path_refuses_downgrades_and_skipped_hard_stops(self):
        sentry.upgrade_path(0, 0)
        sentry.upgrade_path(0, 3)
        with self.assertRaisesRegex(ValueError, 'downgrade'):
            sentry.upgrade_path(3, 1)
        catalog = tuple(dict(entry, hard_stop=index == 2) for index, entry in enumerate(sentry.CATALOG))
        with patch.object(sentry, 'CATALOG', catalog):
            with self.assertRaisesRegex(ValueError, 'hard-stop version 26.10.1'):
                sentry.upgrade_path(0, 3)
            sentry.upgrade_path(0, 2)
            sentry.upgrade_path(2, 3)

    def test_upgrade_requires_settled_complete_state_and_same_profile(self):
        complete = self.complete_state()
        self.assertEqual(sentry.check_upgrade(complete, config(target_version='26.11.0'))['version'], '26.11.0')
        self.assertEqual(sentry.check_upgrade(complete, config(target_version='26.9.0'))['version'], '26.9.0')
        for broken in [{}, dict(complete, settled=False), dict(complete, phase='installed')]:
            with self.subTest(state=broken), self.assertRaisesRegex(ValueError, 'settled, complete'):
                sentry.check_upgrade(broken, config(target_version='26.11.0'))
        with self.assertRaisesRegex(ValueError, 'profile'):
            sentry.check_upgrade(complete, config(target_version='26.11.0', profile='feature-complete'))
        with self.assertRaisesRegex(ValueError, 'downgrade'):
            sentry.check_upgrade(dict(complete, commit=NEW['commit']), config(target_version='26.9.0'))

    def test_upgrade_input_needs_a_catalog_target_but_no_administrator(self):
        sentry.validate_config(config(target_version='26.10.1', admin_email='', admin_password=''), 'upgrade')
        with self.assertRaisesRegex(ValueError, 'target_version is required'):
            sentry.validate_config(config(), 'upgrade')
        for value in ['26.12.0', 'latest', '{{ VERSION }}', 1]:
            with self.subTest(value=value), self.assertRaisesRegex(ValueError, 'target_version'):
                sentry.validate_config(config(target_version=value), 'upgrade')
        with self.assertRaisesRegex(ValueError, 'Administrator'):
            sentry.validate_config(config(admin_password=''), 'install')

    def test_avx2_is_required_only_where_the_catalog_says_so(self):
        cpuinfo = 'processor : 0\nflags : fpu sse4_2 avx\n'
        files = {'/proc/meminfo': 'MemTotal: 16000000 kB\n', '/proc/cpuinfo': cpuinfo}
        with patch.object(pathlib.Path, 'exists', return_value=True), \
                patch.object(pathlib.Path, 'read_text', lambda path: files[str(path)]), \
                patch.object(sentry.os, 'cpu_count', return_value=8), \
                patch.object(sentry.shutil, 'disk_usage', return_value=MagicMock(free=100 * 1024**3)), \
                patch.object(sentry.platform, 'machine', return_value='x86_64'), \
                patch.object(sentry, 'run', return_value='2.40.0'):
            sentry.requirements(config(), OLD)
            with self.assertRaisesRegex(ValueError, 'AVX2'):
                sentry.requirements(config(), NEW)
            files['/proc/cpuinfo'] = cpuinfo.replace('avx', 'avx avx2')
            sentry.requirements(config(), NEW)
            files['/proc/cpuinfo'] = cpuinfo
            with patch.object(sentry.platform, 'machine', return_value='aarch64'):
                sentry.requirements(config(), NEW)

    def test_snuba_tsdb_is_enforced_for_26_11(self):
        file = self.root / 'sentry.conf.py'
        file.write_text('X = 1\n' + TSDB_269)
        sentry.check_tsdb(file, OLD)
        with self.assertRaisesRegex(ValueError, 'SnubaTSDB'):
            sentry.check_tsdb(file, NEW)
        file.write_text('X = 1\n' + TSDB_2611)
        sentry.check_tsdb(file, NEW)
        file.write_text(TSDB_2611 + TSDB_269)
        with self.assertRaisesRegex(ValueError, 'SnubaTSDB'):
            sentry.check_tsdb(file, NEW)

    def test_upgrade_regenerates_python_config_from_new_example_and_keeps_previous_copy(self):
        self.make_source()
        (self.source / 'sentry/sentry.conf.py').write_text('CUSTOM = 1\n' + TSDB_269)
        with patch.object(sentry.os, 'chown'):
            sentry.apply_settings(config(**OIDC), NEW, run_id='run-2', image_files=True)
        regenerated = (self.source / 'sentry/sentry.conf.py').read_text()
        self.assertNotIn('CUSTOM', regenerated)
        self.assertIn(TSDB_2611.strip(), regenerated)
        self.assertIn('# BEGIN AI SUPPORT SENTRY HTTPS', regenerated)
        self.assertIn('# BEGIN AI SUPPORT SENTRY OIDC', regenerated)
        self.assertNotIn(OIDC['oidc_client_secret'], regenerated)
        self.assertIn('CUSTOM = 1', (self.source / 'sentry/sentry.conf.py.pre-run-2').read_text())
        self.assertIn('$ai_support_sentry_forwarded_proto', (self.source / 'nginx.conf').read_text())
        self.assertIn('LAUNCHPAD_RPC_SHARED_SECRET=', (self.source / '.env.custom').read_text())
        self.assertTrue((self.source / 'sentry/enhance-image.sh').exists())
        settings = json.loads((self.source / 'sentry' / sentry.OIDC_SETTINGS).read_text())
        self.assertEqual(settings['client_secret'], OIDC['oidc_client_secret'])

    def test_settings_reapply_keeps_administrator_python_edits(self):
        self.make_source()
        (self.source / 'sentry/sentry.conf.py').write_text('CUSTOM = 1\n' + TSDB_2611)
        with patch.object(sentry.os, 'chown'):
            sentry.apply_settings(config(), NEW)
        self.assertIn('CUSTOM = 1', (self.source / 'sentry/sentry.conf.py').read_text())
        self.assertFalse((self.source / 'sentry/enhance-image.sh').exists())


class OidcTest(HostTest):
    def test_static_cognito_and_generic_https_endpoints_are_accepted(self):
        sentry.validate_config(config(**OIDC))
        sentry.validate_config(config(**dict(OIDC, oidc_issuer='MBC SSO')))
        sentry.validate_config(config(**dict(
            OIDC, oidc_authorization_endpoint='https://login.example.com/authorize',
            oidc_token_endpoint='https://login.example.com/token',
            oidc_userinfo_endpoint='https://login.example.com/userinfo', oidc_issuer='Example IdP')))
        sentry.validate_config(config(oidc_enabled=False, oidc_client_secret=''))

    def test_mbc_sso_workforce_pool_endpoints_are_accepted(self):
        domain = 'https://mbc-shared-workforce-nonprod-058264278704.auth.ap-northeast-1.amazoncognito.com'
        sentry.validate_config(config(**dict(
            OIDC, oidc_authorization_endpoint=domain + '/oauth2/authorize',
            oidc_token_endpoint=domain + '/oauth2/token', oidc_userinfo_endpoint=domain + '/oauth2/userInfo',
            oidc_issuer='https://cognito-idp.ap-northeast-1.amazonaws.com/ap-northeast-1_xSbTaYD7g')))

    def test_open_registration_is_always_disabled(self):
        self.assertIs(json.loads(sentry.render_config(config()))['auth.allow-registration'], False)

    def test_unsafe_values_are_rejected_without_being_echoed(self):
        token = OIDC['oidc_token_endpoint']
        cases = [('oidc_enabled', 'true'), ('oidc_client_id', 'has space'), ('oidc_client_secret', ''),
                 ('oidc_client_secret', 'line\nbreak'), ('oidc_scope', 'openid profile'),
                 ('oidc_scope', 'openid email\nx'),
                 ('oidc_issuer', 'https://cognito-idp.ap-northeast-1.amazonaws.com/x'), ('oidc_issuer', '<script>'),
                 ('oidc_token_endpoint', token.replace('https', 'http')),
                 ('oidc_token_endpoint', token.replace('https://', 'https://user:pw@')),
                 ('oidc_token_endpoint', token + '?x=1'), ('oidc_token_endpoint', token + '#f'),
                 ('oidc_token_endpoint', 'https://169.254.169.254/latest'),
                 ('oidc_token_endpoint', 'https://localhost/t'), ('oidc_token_endpoint', 'https://idp.internal/t'),
                 ('oidc_token_endpoint', 'https://idp.example.com:8443/t'),
                 ('oidc_token_endpoint', token.replace('/oauth2/token', '/token')),
                 ('oidc_token_endpoint', token.replace('mbc-sso', 'other'))]
        for key, value in cases:
            with self.subTest(key=key, value=value):
                with self.assertRaises(ValueError) as caught:
                    sentry.validate_config(config(**dict(OIDC, **{key: value})))
                if isinstance(value, str) and len(value) > 3:
                    self.assertNotIn(value, str(caught.exception))

    def test_block_loads_the_secret_file_and_never_uses_discovery(self):
        file = self.root / 'sentry.conf.py'
        original = 'SENTRY_OPTIONS = {}\n'
        file.write_text(original)
        settings_file = self.root / 'oidc.json'
        with patch.object(sentry.os, 'chown') as chown:
            self.assertTrue(sentry.write_oidc_settings(settings_file, config(**OIDC)))
            chown.assert_called_once_with(settings_file, 999, 999)
            self.assertFalse(sentry.write_oidc_settings(settings_file, config(**OIDC)))
        self.assertEqual(settings_file.stat().st_mode & 0o777, 0o600)
        self.assertTrue(sentry.write_oidc_block(file, config(**OIDC)))
        self.assertFalse(sentry.write_oidc_block(file, config(**OIDC)))
        text = file.read_text()
        self.assertNotIn('OIDC_DOMAIN', text)
        self.assertNotIn(OIDC['oidc_client_secret'], text)
        settings = {}
        exec(compile(text.replace('/etc/sentry/' + sentry.OIDC_SETTINGS, str(settings_file)), 'conf', 'exec'),
             settings)
        self.assertEqual(settings['OIDC_CLIENT_SECRET'], OIDC['oidc_client_secret'])
        self.assertEqual(settings['OIDC_AUTHORIZATION_ENDPOINT'], OIDC['oidc_authorization_endpoint'])
        self.assertEqual(settings['OIDC_USERINFO_ENDPOINT'], OIDC['oidc_userinfo_endpoint'])
        self.assertEqual(settings['OIDC_ISSUER'], OIDC['oidc_issuer'])
        self.assertEqual(settings['OIDC_SCOPE'], 'openid email profile')
        self.assertNotIn('_AI_SUPPORT_SENTRY_OIDC', settings)
        self.assertTrue(sentry.write_oidc_block(file, config()))
        self.assertEqual(file.read_text(), original)
        self.assertTrue(sentry.write_oidc_settings(settings_file, config()))
        self.assertFalse(settings_file.exists())
        file.write_text(original + 'OIDC_DOMAIN = "https://idp.example.com"\n')
        with self.assertRaisesRegex(ValueError, 'OIDC_DOMAIN'):
            sentry.write_oidc_block(file, config(**OIDC))

    def test_plugin_is_installed_by_hash_without_dependencies_and_is_removable(self):
        (self.source / 'sentry').mkdir(parents=True)
        sentry.write_image_files(config(**OIDC))
        script = (self.source / 'sentry/enhance-image.sh').read_text()
        pinned = (self.source / 'sentry/ai-support-requirements.txt').read_text()
        for flag in ['--no-deps', '--require-hashes', '--only-binary=:all:', '--no-cache-dir']:
            self.assertIn(flag, script)
        self.assertEqual(pinned, 'sentry-auth-oidc==9.1.1 --hash=sha256:'
                                 'c5b1bef80cf8754fde4191fed5a76bde6cda8da93344280d3f81abb522801d8f\n')
        self.assertEqual((self.source / 'sentry/enhance-image.sh').stat().st_mode & 0o777, 0o755)
        self.assertNotIn(OIDC['oidc_client_secret'], script + pinned)
        sentry.write_image_files(config())
        self.assertFalse((self.source / 'sentry/enhance-image.sh').exists())
        self.assertFalse((self.source / 'sentry/ai-support-requirements.txt').exists())
        (self.source / 'sentry/enhance-image.sh').write_text('#!/bin/bash\napt-get install -y something\n')
        with self.assertRaisesRegex(ValueError, 'Unmanaged'):
            sentry.write_image_files(config(**OIDC))

    def test_dockerignore_excludes_every_secret_file_idempotently(self):
        (self.source / 'sentry').mkdir(parents=True)
        (self.source / 'sentry/.dockerignore').write_text('custom-entry')
        sentry.write_dockerignore()
        sentry.write_dockerignore()
        self.assertEqual((self.source / 'sentry/.dockerignore').read_text().splitlines(),
                         ['custom-entry', 'config.yml', sentry.OIDC_SETTINGS])

    def test_install_rerun_refuses_a_plugin_setting_the_image_does_not_have(self):
        legacy = self.complete_state()
        sentry.check_resume(legacy, config())
        with self.assertRaisesRegex(ValueError, 'upgrade with the current version'):
            sentry.check_resume(legacy, config(**OIDC))
        sentry.check_resume(dict(legacy, oidc_plugin=True), config(**OIDC))
        with self.assertRaisesRegex(ValueError, 'upgrade'):
            sentry.check_resume(dict(legacy, oidc_plugin=True), config())
        # Before install.sh builds the image, the requested setting simply applies.
        sentry.check_resume(dict(legacy, phase='prepared'), config(**OIDC))
        with self.assertRaisesRegex(ValueError, 'sentry_operation upgrade'):
            sentry.check_resume(legacy, config(target_version=NEW['version']))

    def test_plugin_probe_must_match_the_requested_setting(self):
        with patch.object(sentry, 'compose', return_value='noise\nAI_SUPPORT_OIDC=9.1.1') as compose:
            sentry.verify_plugin(True, {})
            with self.assertRaisesRegex(ValueError, 'OIDC plugin'):
                sentry.verify_plugin(False, {})
            self.assertIn('exec', compose.call_args.args)
        with patch.object(sentry, 'compose', return_value='AI_SUPPORT_OIDC='):
            sentry.verify_plugin(False, {})
            with self.assertRaises(ValueError):
                sentry.verify_plugin(True, {})


class BackupTest(HostTest):
    def test_backup_is_private_verified_and_excludes_installation_secrets(self):
        manifest = self.make_backup()
        target = self.backups / 'run-1'
        self.assertEqual(target.stat().st_mode & 0o777, 0o700)
        self.assertEqual({v['name'] for v in manifest['volumes']},
                         set(sentry.EXTERNAL_VOLUMES) | {'ai-support-sentry_sentry-vroom'})
        for volume in manifest['volumes']:
            file = target / volume['file']
            self.assertEqual(file.stat().st_mode & 0o777, 0o600)
            self.assertEqual((volume['size'], volume['sha256']), (file.stat().st_size, sentry.sha256_file(file)))
        self.assertEqual({f['path'] for f in manifest['files']}, {'.env.custom', 'nginx.conf', 'sentry/config.yml'})
        self.assertEqual({f['path'] for f in manifest['state_files']}, {'launchpad-secret.json'})
        self.assertFalse((target / 'state/config.json').exists())
        self.assertEqual((manifest['version'], manifest['helper_image']), (OLD['version'], HELPER))
        self.assertEqual(sentry.verify_backup('run-1')['run_id'], 'run-1')
        (target / 'volumes/sentry-postgres.tar').write_bytes(b'tampered')
        with self.assertRaisesRegex(ValueError, 'integrity'):
            sentry.verify_backup('run-1')

    def test_manifest_cannot_point_outside_the_backup(self):
        self.make_backup()
        file = self.backups / 'run-1/manifest.json'
        manifest = json.loads(file.read_text())
        mutations = [lambda m: m['files'].append(dict(m['files'][0], path='../../etc/shadow')),
                     lambda m: m['volumes'].append(dict(m['volumes'][0], name='other-volume')),
                     lambda m: m.update(volumes=[v for v in m['volumes'] if v['name'] != 'sentry-postgres']),
                     lambda m: m.update(commit='0' * 40)]
        for index, mutate in enumerate(mutations):
            broken = json.loads(json.dumps(manifest))
            mutate(broken)
            file.write_text(json.dumps(broken))
            with self.subTest(index=index), self.assertRaises(ValueError):
                sentry.verify_backup('run-1')
        with self.assertRaisesRegex(ValueError, 'Invalid backup id'):
            sentry.verify_backup('../run-1')

    def test_restore_never_trusts_unverified_manifest_fields(self):
        self.make_backup()
        file = self.backups / 'run-1/manifest.json'
        manifest = json.loads(file.read_text())
        mutations = [lambda m: m.update(run_id='other'),
                     lambda m: m['files'][0].update(uid='0'),
                     lambda m: m['files'][0].update(mode=0o4755),
                     lambda m: m['files'][0].update(gid=-1),
                     lambda m: m.update(oidc_plugin='yes')]
        for index, mutate in enumerate(mutations):
            broken = json.loads(json.dumps(manifest))
            mutate(broken)
            file.write_text(json.dumps(broken))
            with self.subTest(index=index), self.assertRaises(ValueError):
                sentry.verify_backup('run-1')
        # The archive path is derived from the verified volume name, never from the manifest.
        broken = json.loads(json.dumps(manifest))
        for volume in broken['volumes']:
            volume['file'] = '../elsewhere.tar'
        opened = []
        with patch.object(sentry, 'run', return_value='\n'.join(sentry.EXTERNAL_VOLUMES)), \
                patch.object(sentry, 'stream', side_effect=lambda args, **kw: opened.append(kw.get('stdin'))):
            sentry.restore_volumes(broken, HELPER, {})
        names = [pathlib.Path(f.name).name for f in opened if f is not None]
        self.assertEqual(sorted(names), sorted(v['name'] + '.tar' for v in manifest['volumes']))

    def test_oversized_volumes_are_refused_before_anything_stops(self):
        budget = (sentry.RUNTIME_MAX['upgrade'] - sentry.STOP_BUDGET - sentry.INSTALLER_TIMEOUT['upgrade']
                  - sentry.AFTER_INSTALLER) * sentry.ARCHIVE_BYTES_PER_SECOND
        sentry.check_time_budget(int(budget * 0.9), 'upgrade')
        with self.assertRaisesRegex(ValueError, 'too large'):
            sentry.check_time_budget(int(budget * 1.1), 'upgrade')
        with patch.object(sentry, 'volume_size', return_value=budget), \
                patch.object(sentry.shutil, 'disk_usage', return_value=MagicMock(free=10 * 1024**4)):
            with self.assertRaisesRegex(ValueError, 'too large'):
                sentry.backup_space(['a', 'b'])

    def test_volume_size_tolerates_files_deleted_by_running_services(self):
        mount = self.root / 'mount'
        mount.mkdir()
        (mount / 'kept').write_bytes(b'x' * 10)
        (mount / 'gone').write_bytes(b'y')
        real = sentry.os.lstat

        def lstat(path, *args, **kwargs):
            if str(path).endswith('gone'):
                raise FileNotFoundError(path)
            return real(path, *args, **kwargs)
        with patch.object(sentry, 'run', return_value=str(mount)), patch.object(sentry.os, 'lstat', side_effect=lstat):
            self.assertEqual(sentry.volume_size('sentry-data'), 10)

    def test_backup_never_overwrites_and_removes_itself_when_unverifiable(self):
        self.make_backup('run-1')
        with self.assertRaisesRegex(ValueError, 'already exists'):
            self.make_backup('run-1')
        self.assertTrue((self.backups / 'run-1/manifest.json').exists())
        shutil.rmtree(self.source)
        with patch.object(sentry, 'verify_backup', side_effect=ValueError('Backup integrity check failed')):
            with self.assertRaisesRegex(ValueError, 'integrity'):
                self.make_backup('run-2')
        self.assertFalse((self.backups / 'run-2').exists())

    def test_restore_is_refused_when_the_archives_cannot_fit_the_time_limit(self):
        sentry.save_state(self.complete_state(run_id='run-3', phase='upgrading', settled=False))
        manifest = {'volumes': [{'size': 10 * 1024**4}]}
        with patch.object(sentry, 'verify_backup', return_value=manifest), \
                patch.object(sentry, 'restore_helper_image', return_value=HELPER), \
                patch.object(sentry, 'remove_project_containers') as remove:
            with self.assertRaisesRegex(ValueError, 'too large'):
                sentry.worker('run-4', 'restore', 'run-2')
        remove.assert_not_called()
        self.assertEqual(sentry.state()['error_code'], 'time_budget_exceeded')

    def test_unreadable_manifests_do_not_break_pruning(self):
        self.make_backup('good', created=2000.0)
        shutil.rmtree(self.source)
        (self.backups / 'dir-manifest/manifest.json').mkdir(parents=True)
        for name, text in [('broken', '{'), ('odd', '{"created_at": "x"}'), ('nan', '{"created_at": NaN}')]:
            (self.backups / name).mkdir()
            (self.backups / name / 'manifest.json').write_text(text)
        sentry.prune_backups('good')
        self.assertEqual(sorted(p.name for p in self.backups.iterdir()), ['broken', 'dir-manifest', 'good', 'nan', 'odd'])

    def test_only_the_latest_two_complete_backups_are_kept(self):
        for index, run_id in enumerate(['old', 'middle', 'new']):
            self.make_backup(run_id, created=1000.0 + index)
            shutil.rmtree(self.source)
        (self.backups / 'incomplete').mkdir()
        sentry.prune_backups('new')
        self.assertEqual(sorted(p.name for p in self.backups.iterdir()), ['middle', 'new'])

    def test_backup_space_requires_volume_total_plus_margin(self):
        # Two 10 GiB volumes need 2 x 10 x 1.2 + 20 = 44 GiB free.
        with patch.object(sentry, 'volume_size', return_value=10 * 1024**3):
            with patch.object(sentry.shutil, 'disk_usage', return_value=MagicMock(free=43 * 1024**3)):
                with self.assertRaisesRegex(ValueError, 'Insufficient free disk'):
                    sentry.backup_space(['a', 'b'])
            with patch.object(sentry.shutil, 'disk_usage', return_value=MagicMock(free=44 * 1024**3)):
                sentry.backup_space(['a', 'b'])
        self.assertEqual(self.backups.stat().st_mode & 0o777, 0o700)

    def test_volume_size_counts_every_entry(self):
        mount = self.root / 'mount'
        (mount / 'd').mkdir(parents=True)
        (mount / 'd/file').write_bytes(b'x' * 100)
        with patch.object(sentry, 'run', return_value=str(mount)):
            self.assertGreaterEqual(sentry.volume_size('sentry-data'), 100)

    def test_project_volume_selection_refuses_an_interrupted_postgres_upgrade(self):
        listing = '\n'.join(sentry.EXTERNAL_VOLUMES + ('ai-support-sentry_sentry-secrets', 'unrelated'))
        with patch.object(sentry, 'run', return_value=listing):
            self.assertIn('ai-support-sentry_sentry-secrets', sentry.project_volumes())
            self.assertNotIn('unrelated', sentry.project_volumes())
        with patch.object(sentry, 'run', return_value=listing + '\nsentry-postgres-new'):
            with self.assertRaisesRegex(ValueError, 'sentry-postgres-new'):
                sentry.project_volumes()
        with patch.object(sentry, 'run', return_value='sentry-data'):
            with self.assertRaisesRegex(ValueError, 'missing'):
                sentry.project_volumes()

    def test_helper_image_is_the_local_busybox_and_never_pulled(self):
        with patch.object(sentry, 'run', return_value=HELPER) as run:
            self.assertEqual(sentry.helper_image(), HELPER)
        self.assertEqual(run.call_args.args[0][-1], 'busybox')
        with patch.object(sentry, 'run', side_effect=RuntimeError('missing')):
            with self.assertRaisesRegex(ValueError, 'busybox'):
                sentry.helper_image()
        args = sentry.helper(HELPER, 'sentry-data', 'true', read_only=True)
        self.assertEqual(args[:2], [sentry.DOCKER, 'run'])
        self.assertIn('sentry-data:/volume:ro', args)

    def test_stack_must_be_fully_stopped_before_backup(self):
        with patch.object(sentry, 'compose') as compose, patch.object(sentry, 'run', return_value='abc'):
            with self.assertRaisesRegex(ValueError, 'still running'):
                sentry.stop_stack({})
        self.assertEqual(compose.call_args.args[:1], ('stop',))

    def test_volume_restore_clears_and_extracts_with_numeric_owners(self):
        manifest = self.make_backup()
        calls = []
        listing = '\n'.join(sentry.EXTERNAL_VOLUMES + ('sentry-postgres-new',))
        with patch.object(sentry, 'run', return_value=listing) as run, \
                patch.object(sentry, 'stream', side_effect=lambda args, **kw: calls.append((args, kw))):
            sentry.restore_volumes(manifest, HELPER, {})
        run.assert_any_call(['/usr/bin/docker', 'volume', 'rm', 'sentry-postgres-new'])
        run.assert_any_call(['/usr/bin/docker', 'volume', 'create', '--label', sentry.PROJECT_LABEL, '--label',
                             'com.docker.compose.volume=sentry-vroom', 'ai-support-sentry_sentry-vroom'])
        extracts = [args for args, kw in calls if kw.get('stdin') is not None]
        self.assertEqual(len(extracts), len(manifest['volumes']))
        self.assertTrue(all('--numeric-owner' in args and '-i' in args for args in extracts))
        self.assertTrue(all(not args[args.index('-v') + 1].endswith(':ro') for args, _ in calls))

    def test_restore_files_drops_image_files_the_backup_did_not_have(self):
        manifest = self.make_backup()
        (self.source / 'sentry/enhance-image.sh').write_text(sentry.ENHANCE_SCRIPT)
        (self.source / 'sentry/ai-support-oidc.json').write_text('{}')
        (self.source / 'sentry/config.yml').write_text('changed')
        (self.root / 'launchpad-secret.json').write_text('changed')
        with patch.object(sentry.os, 'chown'):
            sentry.restore_files(manifest)
        self.assertFalse((self.source / 'sentry/enhance-image.sh').exists())
        self.assertFalse((self.source / 'sentry/ai-support-oidc.json').exists())
        self.assertEqual((self.source / 'sentry/config.yml').read_text(), '{"system.secret-key": "k"}')
        self.assertEqual((self.root / 'launchpad-secret.json').read_text(), '{"secret": "x"}')


class FlowTest(HostTest):
    def run_upgrade(self, failing=None):
        sentry.save_state(self.complete_state())
        sentry.atomic_json(sentry.run_input('run-2'), config(target_version='26.11.0', **OIDC))
        phases = []
        save = sentry.save_state

        def record(value):
            phases.append(value.get('phase'))
            save(value)

        def step(name):
            def effect(*args, **kwargs):
                if name == failing:
                    raise RuntimeError('Command failed during ' + name)
                if name == 'run' and args[0][:1] == ['git']:
                    return OLD['commit']
                if name == 'backup':
                    self.backed_up_version = args[1]['version']
                return ''
            return effect

        names = ('fetch_release', 'check_upgrade_files', 'project_volumes', 'backup_space', 'stop_stack', 'backup', 'prune_backups',
                 'checkout', 'apply_settings', 'run', 'compose', 'requirements', 'check_source_clean',
                 'verify_plugin', 'verify_url')
        with contextlib.ExitStack() as stack:
            mocks = {name: stack.enter_context(patch.object(sentry, name, side_effect=step(name))) for name in names}
            stack.enter_context(patch.object(sentry, 'save_state', side_effect=record))
            with contextlib.suppress(RuntimeError, ValueError):
                sentry.worker('run-2', 'upgrade')
        return phases, mocks

    def test_upgrade_backs_up_before_switching_commits_and_records_the_new_version(self):
        phases, mocks = self.run_upgrade()
        self.assertEqual(phases[1:4], ['backing-up', 'upgrading', 'installed'])
        final = sentry.state()
        self.assertEqual((final['phase'], final['settled'], final['version'], final['commit']),
                         ('complete', True, '26.11.0', NEW['commit']))
        self.assertEqual((final['previous_version'], final['backup_id'], final['completed_run']),
                         ('26.9.0', 'run-2', 'run-2'))
        self.assertIs(final['oidc_plugin'], True)
        self.assertEqual(final['publication'], 'verified')
        self.assertFalse(sentry.run_input('run-2').exists())
        self.assertEqual(mocks['apply_settings'].call_args.kwargs, {'run_id': 'run-2', 'image_files': True})
        self.assertEqual(self.backed_up_version, '26.9.0')
        installer = [c for c in mocks['run'].call_args_list if c.args[0][:2] == ['bash', './install.sh']]
        self.assertEqual(installer[0].args[0][2:], sentry.INSTALL_FLAGS)
        self.assertEqual(installer[0].kwargs['timeout'], sentry.INSTALLER_TIMEOUT['upgrade'])
        mocks['verify_plugin'].assert_called_once_with(True, ANY)
        public = sentry.public_state()
        self.assertEqual((public['version'], public['operation']), ('26.11.0', 'upgrade'))
        self.assertNotIn('error_code', public)

    def test_failed_backup_restarts_the_old_version_but_stays_unsettled(self):
        phases, mocks = self.run_upgrade(failing='backup')
        final = sentry.state()
        self.assertEqual((final['phase'], final['settled'], final['error_code']),
                         ('backing-up', False, 'backup_failed'))
        self.assertEqual(final['commit'], OLD['commit'])
        mocks['compose'].assert_called_with('up', '-d', '--wait', '--wait-timeout', '300', env=ANY, timeout=360)
        self.assertNotIn('upgrading', phases)
        mocks['checkout'].assert_not_called()

    def test_failed_backup_removes_its_partial_archive(self):
        (self.backups / 'run-2/volumes').mkdir(parents=True)
        (self.backups / 'run-2/volumes/sentry-data.tar').write_bytes(b'partial')
        self.run_upgrade(failing='backup')
        self.assertFalse((self.backups / 'run-2').exists())

    def test_upgrade_stops_before_the_point_of_no_return_when_time_is_short(self):
        with patch.object(sentry, 'RUNTIME_MAX', dict(sentry.RUNTIME_MAX, upgrade=60)):
            phases, mocks = self.run_upgrade()
        final = sentry.state()
        self.assertEqual((final['phase'], final['error_code']), ('backing-up', 'backup_failed'))
        self.assertNotIn('upgrading', phases)
        mocks['checkout'].assert_not_called()

    def test_role_edits_to_the_target_files_are_checked_before_stopping(self):
        self.make_source()
        upstream = {'sentry/sentry.conf.example.py': 'X = 1\n' + TSDB_269,
                    'nginx.conf': 'http {\n    proxy_set_header X-Forwarded-Proto $scheme;\n}\n'}

        def show(args, **kwargs):
            return upstream[args[2].split(':', 1)[1]]
        with patch.object(sentry, 'run', side_effect=show):
            with self.assertRaisesRegex(ValueError, 'SnubaTSDB'):
                sentry.check_upgrade_files(config(), NEW, self.root / 'check')
            sentry.check_upgrade_files(config(**OIDC), OLD, self.root / 'check')
            upstream['nginx.conf'] = 'http {\n}\n'
            with self.assertRaisesRegex(ValueError, 'Nginx'):
                sentry.check_upgrade_files(config(), OLD, self.root / 'check')
        self.assertFalse((self.root / 'check').exists())
        (self.source / 'sentry/enhance-image.sh').write_text('#!/bin/bash\necho custom\n')
        with self.assertRaisesRegex(ValueError, 'Unmanaged'):
            sentry.check_upgrade_files(config(), OLD, self.root / 'check')

    def test_failed_upgrade_is_never_marked_retryable(self):
        self.run_upgrade(failing='checkout')
        final = sentry.state()
        self.assertEqual((final['phase'], final['settled'], final['error_code']),
                         ('upgrading', False, 'upgrade_failed'))
        self.assertEqual(final['version'], '26.9.0')
        with patch.object(sentry, 'active', return_value=False), patch.object(sentry, 'containers', return_value=[]):
            with self.assertRaisesRegex(ValueError, 'sentry_restore_backup run-2'):
                sentry.main(['diagnose'])
            self.assertFalse(sentry.state()['settled'])
            with self.assertRaisesRegex(ValueError, 'unresolved'):
                sentry.preflight('upgrade')
            with self.assertRaisesRegex(ValueError, 'unresolved'):
                sentry.preflight('install')
            sentry.preflight('restore')

    def test_failure_after_the_installer_can_be_diagnosed_without_restore(self):
        self.run_upgrade(failing='verify_plugin')
        final = sentry.state()
        self.assertEqual((final['phase'], final['error_code'], final['commit']),
                         ('installed', 'start_failed', NEW['commit']))
        with patch.object(sentry, 'active', return_value=False), patch.object(sentry, 'containers', return_value=[]), \
                patch.object(sentry, 'run', return_value=NEW['commit']), patch('builtins.print'):
            sentry.main(['diagnose'])
        self.assertTrue(sentry.state()['settled'])

    def test_diagnose_brings_an_interrupted_backup_back_online(self):
        sentry.save_state(self.complete_state(run_id='run-2', phase='backing-up', settled=False,
                                              error_code='backup_failed'))
        with patch.object(sentry, 'active', return_value=False), patch.object(sentry, 'containers', return_value=[]), \
                patch.object(sentry, 'run', return_value=OLD['commit']), \
                patch.object(sentry, 'compose') as compose, patch.object(sentry, 'verify_url') as verify, \
                patch('builtins.print'):
            sentry.main(['diagnose'])
        compose.assert_called_once()
        verify.assert_called_once_with({}, external=False)
        self.assertEqual((sentry.state()['phase'], sentry.state()['settled']), ('complete', True))

    def test_diagnose_refuses_an_interrupted_restore(self):
        sentry.save_state(self.complete_state(phase='restoring', settled=False, backup_id='run-2'))
        with patch.object(sentry, 'active', return_value=False), patch.object(sentry, 'containers', return_value=[]):
            with self.assertRaisesRegex(ValueError, 'restore again'):
                sentry.main(['diagnose'])
        self.assertFalse(sentry.state()['settled'])

    def test_stop_during_backup_never_settles(self):
        sentry.save_state(self.complete_state(run_id='run-2', phase='backing-up', settled=False))
        with patch.object(sentry, 'run'), patch.object(sentry, 'active', return_value=False), \
                patch.object(sentry, 'containers', return_value=[]):
            sentry.stop('run-2')
        self.assertEqual((sentry.state()['settled'], sentry.state()['stop_state']), (False, 'confirmed'))

    def test_restore_rejects_a_bad_backup_without_touching_the_host(self):
        sentry.save_state(self.complete_state(run_id='run-3', phase='upgrading', settled=False))
        with patch.object(sentry, 'verify_backup', side_effect=ValueError('Backup integrity check failed')), \
                patch.object(sentry, 'remove_project_containers') as remove:
            with self.assertRaisesRegex(ValueError, 'integrity'):
                sentry.worker('run-4', 'restore', 'run-2')
        remove.assert_not_called()
        final = sentry.state()
        self.assertEqual((final['phase'], final['settled'], final['error_code']),
                         ('upgrading', False, 'backup_invalid'))

    def test_restore_returns_to_the_backed_up_version(self):
        manifest = self.make_backup('run-2', oidc_plugin=False)
        sentry.save_state(self.complete_state(run_id='run-2', phase='upgrading', settled=False, commit=NEW['commit'],
                                              version='26.11.0', oidc_plugin=True))
        order = []
        names = ('fetch_release', 'remove_project_containers', 'restore_volumes', 'checkout', 'restore_files')
        with contextlib.ExitStack() as stack:
            for name in names:
                stack.enter_context(patch.object(sentry, name, side_effect=lambda *a, n=name, **k: order.append(n)))
            stack.enter_context(patch.object(sentry, 'restore_helper_image', return_value=HELPER))
            run = stack.enter_context(patch.object(sentry, 'run', return_value=''))
            stack.enter_context(patch.object(sentry, 'compose', return_value=''))
            plugin = stack.enter_context(patch.object(sentry, 'verify_plugin'))
            stack.enter_context(patch.object(sentry, 'verify_url'))
            sentry.worker('run-4', 'restore', 'run-2')
        self.assertEqual(order, list(names))
        self.assertEqual(run.call_args.args[0][:2], ['bash', './install.sh'])
        self.assertEqual(run.call_args.kwargs['timeout'], sentry.INSTALLER_TIMEOUT['restore'])
        plugin.assert_called_once_with(False, ANY)
        final = sentry.state()
        self.assertEqual((final['phase'], final['settled'], final['version'], final['commit']),
                         ('complete', True, '26.9.0', OLD['commit']))
        self.assertEqual((final['completed_run'], final['publication'], final['oidc_plugin']),
                         ('run-4', 'verified', False))
        self.assertEqual(manifest['run_id'], 'run-2')

    def test_restore_start_keeps_safety_state_until_the_worker_changes_the_host(self):
        (self.backups / 'run-2').mkdir(parents=True)
        (self.backups / 'run-2/manifest.json').write_text('{}')
        sentry.save_state(self.complete_state(run_id='run-2', phase='upgrading', settled=False,
                                              stop_state='confirmed', completed_run='old'))
        units = []
        with patch.object(sentry, 'active', return_value=False), patch.object(sentry, 'containers', return_value=[]), \
                patch.object(sentry, 'run', return_value=''), \
                patch.object(pathlib.Path, 'write_text', lambda path, text: units.append(text)):
            sentry.main(['start', 'run-4', 'restore', 'run-2'])
        self.assertIn('RuntimeMaxSec=7200', units[0])
        self.assertIn('worker run-4 restore run-2\n', units[0])
        final = sentry.state()
        self.assertEqual((final['run_id'], final['settled'], final['phase']), ('run-4', False, 'upgrading'))
        self.assertNotIn('stop_state', final)
        self.assertNotIn('completed_run', final)
        with patch.object(sentry, 'containers', return_value=[]):
            for bad in ['../x', '', 'missing']:
                with self.subTest(bad=bad), self.assertRaises(ValueError):
                    sentry.check_restore(final, bad)
            with self.assertRaisesRegex(ValueError, 'reached the upgrade stage'):
                sentry.check_restore(dict(final, phase='installing'), 'run-2')
        with patch.object(sentry, 'containers', return_value=['c']), self.assertRaisesRegex(ValueError, 'still running'):
            sentry.check_restore(final, 'run-2')

    def test_upgrade_start_checks_everything_before_changing_state(self):
        sentry.save_state(self.complete_state())
        sentry.atomic_json(self.root / 'config.json', config(target_version='26.11.0'))
        units = []
        with patch.object(sentry, 'active', return_value=False), patch.object(sentry, 'requirements') as needs, \
                patch.object(sentry, 'check_source_clean'), patch.object(sentry, 'project_volumes', return_value=['v']), \
                patch.object(sentry, 'backup_space') as space, patch.object(sentry, 'helper_image') as image, \
                patch.object(sentry, 'run', return_value=''), \
                patch.object(pathlib.Path, 'write_text', lambda path, text: units.append(text)):
            sentry.main(['start', 'run-2', 'upgrade'])
        self.assertEqual(needs.call_args.args[1]['version'], '26.11.0')
        space.assert_called_once_with(['v'])
        image.assert_called_once()
        self.assertIn('RuntimeMaxSec=7200', units[0])
        self.assertIn('worker run-2 upgrade\n', units[0])
        # The queued worker owns its input; the shared file is gone so a later start cannot touch it.
        self.assertFalse((self.root / 'config.json').exists())
        self.assertTrue(sentry.run_input('run-2').exists())
        final = sentry.state()
        self.assertEqual((final['phase'], final['settled'], final['commit']), ('complete', False, OLD['commit']))
        sentry.save_state(self.complete_state(settled=False))
        with patch.object(sentry, 'active', return_value=False), self.assertRaisesRegex(ValueError, 'unresolved'):
            sentry.main(['start', 'run-3', 'upgrade'])

    def test_rejected_start_removes_the_secret_input(self):
        sentry.save_state(self.complete_state(settled=False))
        sentry.atomic_json(self.root / 'config.json', config(target_version='26.11.0', **OIDC))
        with patch.object(sentry, 'active', return_value=False), self.assertRaisesRegex(ValueError, 'unresolved'):
            sentry.main(['start', 'run-3', 'upgrade'])
        self.assertFalse((self.root / 'config.json').exists())

    def test_failed_queueing_removes_the_run_copy_of_the_secret_input(self):
        sentry.save_state(self.complete_state())
        sentry.atomic_json(self.root / 'config.json', config(target_version='26.11.0', **OIDC))

        def fail_on_systemctl(args, **kwargs):
            if args[0] == 'systemctl':
                raise RuntimeError('Command failed during systemctl')
            return ''
        with patch.object(sentry, 'active', return_value=False), patch.object(sentry, 'requirements'), \
                patch.object(sentry, 'check_source_clean'), patch.object(sentry, 'project_volumes', return_value=[]), \
                patch.object(sentry, 'backup_space'), patch.object(sentry, 'helper_image'), \
                patch.object(sentry, 'run', side_effect=fail_on_systemctl), patch.object(pathlib.Path, 'write_text'):
            with self.assertRaises(RuntimeError):
                sentry.main(['start', 'run-2', 'upgrade'])
        self.assertFalse((self.root / 'config.json').exists())
        self.assertFalse(sentry.run_input('run-2').exists())

    def test_unmanaged_enhance_image_is_refused_at_start(self):
        sentry.save_state(self.complete_state())
        sentry.atomic_json(self.root / 'config.json', config(target_version='26.11.0'))
        (self.source / 'sentry').mkdir(parents=True)
        (self.source / 'sentry/enhance-image.sh').write_text('#!/bin/bash\necho custom\n')
        with patch.object(sentry, 'active', return_value=False), patch.object(sentry, 'check_source_clean'):
            with self.assertRaisesRegex(ValueError, 'Unmanaged'):
                sentry.main(['start', 'run-2', 'upgrade'])
        self.assertTrue(sentry.state()['settled'])

    def test_install_unit_keeps_its_one_hour_limit_and_defaults_to_newest_version(self):
        sentry.atomic_json(self.root / 'config.json', config())
        units = []
        with patch.object(sentry, 'active', return_value=False), patch.object(sentry, 'requirements'), \
                patch.object(sentry, 'run', return_value=''), \
                patch.object(pathlib.Path, 'write_text', lambda path, text: units.append(text)):
            sentry.main(['start', 'run-1'])
        self.assertIn('RuntimeMaxSec=3600', units[0])
        self.assertIn('worker run-1 install\n', units[0])
        self.assertEqual(sentry.state()['version'], sentry.VERSION)

    def test_fresh_install_may_pin_an_older_catalog_version(self):
        sentry.atomic_json(self.root / 'config.json', config(target_version='26.9.0'))
        with patch.object(sentry, 'active', return_value=False), patch.object(sentry, 'requirements'), \
                patch.object(sentry, 'run', return_value=''), patch.object(pathlib.Path, 'write_text'):
            sentry.main(['start', 'run-1'])
        self.assertEqual((sentry.state()['version'], sentry.state()['commit']), ('26.9.0', OLD['commit']))

    def test_source_may_differ_from_upstream_only_by_the_role_nginx_patch(self):
        with patch.object(sentry, 'run', return_value=' M nginx.conf'):
            sentry.check_source_clean()
        with patch.object(sentry, 'run', return_value=' M nginx.conf\n M docker-compose.yml'):
            with self.assertRaisesRegex(ValueError, 'modified'):
                sentry.check_source_clean()

    def test_release_fetch_verifies_the_pinned_commit(self):
        with patch.object(sentry.subprocess, 'run', return_value=MagicMock(returncode=1)), \
                patch.object(sentry, 'run', side_effect=['', 'f' * 40]) as run:
            with self.assertRaisesRegex(ValueError, 'does not match'):
                sentry.fetch_release(NEW)
        self.assertEqual(run.call_args_list[0].args[0][:3], ['git', 'fetch', '--no-tags'])
        self.assertIn(sentry.UPSTREAM, run.call_args_list[0].args[0])
        with patch.object(sentry.subprocess, 'run', return_value=MagicMock(returncode=0)), \
                patch.object(sentry, 'run') as run:
            sentry.fetch_release(NEW)
        run.assert_not_called()

    def test_checkout_restores_the_role_patched_file_first(self):
        with patch.object(sentry, 'run', side_effect=['', '', NEW['commit']]) as run:
            sentry.checkout(NEW)
        self.assertEqual(run.call_args_list[0].args[0], ['git', 'checkout', '--', 'nginx.conf'])
        self.assertEqual(run.call_args_list[1].args[0], ['git', 'checkout', '--detach', NEW['commit']])

    def test_status_reports_version_for_legacy_state(self):
        sentry.save_state({'run_id': 'old', 'phase': 'complete', 'settled': True, 'commit': OLD['commit'],
                           'profile': 'errors-only'})
        self.assertEqual(sentry.public_state()['version'], '26.9.0')


class RoleTest(unittest.TestCase):
    def test_role_passes_operation_inputs_and_waits_long_enough(self):
        import yaml
        tasks = yaml.safe_load((SOURCE.parents[1] / 'tasks/main.yml').read_text())
        by_name = {task['name']: task for task in tasks}
        write = by_name['sentry : Write protected installation input']
        content = write['ansible.builtin.copy']['content']
        for key in ['target_version', 'oidc_client_secret', 'oidc_authorization_endpoint', 'oidc_scope']:
            self.assertIn("'" + key + "'", content)
        self.assertEqual(write['when'], "sentry_operation in ['install', 'upgrade']")
        self.assertIs(write['diff'], False)
        start = by_name['sentry : Start bounded installation, upgrade or restore']['ansible.builtin.command']['argv']
        self.assertIn('sentry_restore_backup', start)
        wait = by_name['sentry : Wait for supervised operation completion']
        self.assertIn('1560', wait['retries'])
        self.assertGreaterEqual(1560 * wait['delay'], sentry.RUNTIME_MAX['upgrade'])
        self.assertGreaterEqual(790 * wait['delay'], sentry.RUNTIME_MAX['install'])
        self.assertLess(sentry.INSTALLER_TIMEOUT['upgrade'], sentry.RUNTIME_MAX['upgrade'])
        assertion = by_name['sentry : Require successful completion of this execution']['ansible.builtin.assert']
        self.assertTrue(any('completed_run' in condition for condition in assertion['that']))
        self.assertTrue(any('error_code is not defined' in condition for condition in assertion['that']))
        defaults = yaml.safe_load((SOURCE.parents[1] / 'defaults/main.yml').read_text())
        self.assertEqual(defaults['sentry_oidc_scope'], 'openid email profile')
        self.assertIs(defaults['sentry_oidc_enabled'], False)
        self.assertEqual(defaults['sentry_target_version'], '')


if __name__ == '__main__':
    unittest.main()
