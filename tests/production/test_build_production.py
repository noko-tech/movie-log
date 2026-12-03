"""Offline release safety checks. Synthetic keys and responses only; no browser."""
import contextlib
import hashlib
from html.parser import HTMLParser
import io
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "scripts"))
import build_production as production
import build_pages as pages
import build_staging as staging


def fixture_config():
    return {"environment": "PRODUCTION", "site_url": production.SITE_URL,
            "supabase_url": production.SUPABASE_URL, "confirmed_project_ref": production.PROJECT_REF,
            "supabase_publishable_key": "sb_publishable_SYNTHETIC_PRODUCTION_ONLY_1234567890"}


class Controls(HTMLParser):
    def __init__(self, text):
        super().__init__(); self.ids = {}; self.feed(text)

    def handle_starttag(self, tag, attrs):
        attrs = dict(attrs)
        if "id" in attrs:
            self.ids[attrs["id"]] = attrs


class ProductionTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.source = (ROOT / "index.html").read_text()
        cls.config = fixture_config()
        # One representative generated artifact; individual failures mutate copies.
        cls.files, _ = production.public_files(ROOT, cls.config)

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="movie-log-production-unit-")
        self.addCleanup(self.temp.cleanup)
        self.base = Path(self.temp.name); self.output = self.base / "site"

    def test_example_has_no_guessed_key_and_missing_config_never_creates_output(self):
        for config in [ROOT / "deploy/production.example.json", self.base / "missing.json"]:
            with self.subTest(config=config.name):
                output = io.StringIO()
                with contextlib.redirect_stderr(output):
                    self.assertEqual(production.main(["--config", str(config), "--output", str(self.output)]), 1)
                self.assertFalse(self.output.exists())

    def test_actions_build_and_verify_use_pinned_key_and_no_local_config(self):
        key = self.config["supabase_publishable_key"]
        digest = hashlib.sha256(key.encode("ascii")).hexdigest()
        args = ["--github-actions", "--output", str(self.output)]
        messages = io.StringIO()
        with patch.dict(os.environ, {"MOVIE_LOG_PRODUCTION_PUBLISHABLE_KEY": key}), \
                patch.object(production, "ACTIONS_KEY_SHA256", digest), \
                patch.object(production, "load_config", side_effect=AssertionError("read local config")), \
                contextlib.redirect_stdout(messages), contextlib.redirect_stderr(messages):
            self.assertEqual(production.main(args), 0)
            self.assertEqual(production.main(args + ["--verify-only"]), 0)
        pages.verify_output(self.output, self.files)
        self.assertNotIn(key, messages.getvalue())

    def test_actions_rejects_missing_invalid_or_other_project_key_before_writing(self):
        keys = [None, "", " ", "sb_publishable_OTHER_PROJECT_ONLY_1234567890",
                "sb_secret_SYNTHETIC_ONLY_12345678", "eyJfakehead.fakepayload.fakesignature"]
        for index, key in enumerate(keys):
            env = {"MOVIE_LOG_PRODUCTION_PUBLISHABLE_KEY": key} if key is not None else {}
            messages = io.StringIO()
            with self.subTest(case=index), patch.dict(os.environ, env, clear=True), \
                    patch.object(production, "load_config", side_effect=AssertionError("read local config")), \
                    contextlib.redirect_stdout(messages), contextlib.redirect_stderr(messages):
                self.assertEqual(production.main(["--github-actions", "--output", str(self.output)]), 1)
                self.assertFalse(self.output.exists())
                if key and key.strip():
                    self.assertNotIn(key, messages.getvalue())

    def test_actions_and_local_config_are_exclusive_and_local_mode_has_no_env_fallback(self):
        local_args = ["--config", str(self.base / "missing.json"), "--output", str(self.output)]
        with patch.dict(os.environ, {"MOVIE_LOG_PRODUCTION_PUBLISHABLE_KEY": self.config["supabase_publishable_key"]}), \
                patch.object(production, "load_actions_config", side_effect=AssertionError("read Actions settings")), \
                contextlib.redirect_stderr(io.StringIO()):
            self.assertEqual(production.main(local_args), 1)
            with self.assertRaises(SystemExit) as stopped:
                production.main(["--github-actions", *local_args])
        self.assertEqual(stopped.exception.code, 2)
        self.assertFalse(self.output.exists())

    def test_only_exact_confirmed_production_connection_is_accepted(self):
        for name, value in [("environment", "STAGING"), ("environment", "LOCAL"),
                            ("site_url", production.SITE_URL.rstrip('/')), ("site_url", production.SITE_URL + "preview/"),
                            ("supabase_url", "https://ghyzmaggkjppxjahkuvj.supabase.co"),
                            ("supabase_url", production.SUPABASE_URL + '/'),
                            ("supabase_url", production.SUPABASE_URL + '@evil.example/'),
                            ("confirmed_project_ref", "ghyzmaggkjppxjahkuvj")]:
            with self.subTest(name=name), self.assertRaises(pages.BuildError):
                production.config_values(dict(self.config, **{name: value}))

    def test_secret_legacy_anon_malformed_and_empty_keys_are_rejected(self):
        for key in ['', 'sb_secret_SYNTHETIC_ONLY_12345678', 'eyJfakehead.fakepayload.fakesignature',
                    'sb_publishable_short', 'sb_publishable_\"</script>', ' ' + self.config['supabase_publishable_key']]:
            with self.subTest(kind=key[:2]), self.assertRaises(pages.BuildError) as caught:
                production.config_values(dict(self.config, supabase_publishable_key=key))
            if key: self.assertNotIn(key, str(caught.exception))

    def test_extra_fields_missing_fields_wrong_types_and_duplicate_keys_fail(self):
        for config in [dict(self.config, client_secret='SYNTHETIC_PRIVATE'), dict(self.config, environment=True),
                       {k: v for k, v in self.config.items() if k != 'confirmed_project_ref'}, []]:
            with self.assertRaises(pages.BuildError): production.config_values(config)
        path = self.base / 'config.json'
        path.write_text(json.dumps(self.config).replace('{', '{"environment":"STAGING",', 1))
        with self.assertRaises(pages.BuildError): production.load_config(path)

    def test_config_links_oversize_invalid_json_and_invalid_encoding_fail(self):
        path = self.base / 'config.json'; path.write_text(json.dumps(self.config))
        self.assertEqual(production.load_config(path), self.config)
        alias = self.base / 'alias.json'; alias.symlink_to(path)
        with self.assertRaises(pages.BuildError): production.load_config(alias)
        hardlink = self.base / 'hardlink.json'; hardlink.hardlink_to(path) if hasattr(hardlink, 'hardlink_to') else __import__('os').link(path, hardlink)
        with self.assertRaises(pages.BuildError): production.load_config(path)
        hardlink.unlink()
        for data in [b'x' * 8193, b'{SYNTHETIC_PRIVATE', b'\xff']:
            path.write_bytes(data)
            with self.assertRaises(pages.BuildError) as caught: production.load_config(path)
            self.assertNotIn('SYNTHETIC_PRIVATE', str(caught.exception))

    def test_known_local_and_staging_keys_cannot_be_reused(self):
        local = re.search(r'const publishableKey = "([^"\n]*)";', self.source)[1]
        with self.assertRaises(pages.BuildError):
            production.public_files(ROOT, dict(self.config, supabase_publishable_key=local))
        fixture = self.base / 'source'; shutil.copytree(ROOT / 'deploy', fixture / 'deploy', ignore=shutil.ignore_patterns('*.local.json'))
        shutil.copytree(ROOT / 'assets', fixture / 'assets'); (fixture / 'index.html').write_text(self.source)
        (fixture / 'deploy/staging.local.json').write_text(json.dumps({'supabase_publishable_key': self.config['supabase_publishable_key']}))
        with self.assertRaises(pages.BuildError): production.public_files(fixture, self.config)

    def test_controls_restore_writer_and_manual_migration_are_absent(self):
        html = self.files['index.html'].decode(); controls = Controls(html).ids
        self.assertNotIn('backupRestoreBtn', controls); self.assertNotIn('backupFileInput', controls)
        self.assertNotIn('disabled', controls['backupSaveBtn'])
        self.assertIn('profileImageChange', controls)
        for name in production.FORBIDDEN_NAMES: self.assertNotIn(name, html)
        self.assertNotIn('バックアップから復元', html)

    def test_generated_login_form_only_offers_existing_email_accounts(self):
        html = self.files['index.html'].decode()
        form = re.search(r'<form id="authForm"[^>]*>(.*?)</form>', html, re.S)[1]
        controls = Controls(form).ids
        self.assertEqual(set(controls), {'authTitle', 'authEmail', 'authPassword', 'authSubmitBtn'})
        self.assertEqual(controls['authEmail']['type'], 'email')
        self.assertEqual(controls['authPassword']['autocomplete'], 'current-password')
        self.assertEqual(controls['authSubmitBtn']['type'], 'submit')
        self.assertIn('aria-controls="authPassword"', form)
        self.assertNotRegex(form, r'<a\b|formaction=|新規登録|Google|招待|または')
        # Account registration is distinct from registering a movie or resetting a profile name.
        self.assertIn('標準の表示名に戻す', html)
        self.assertIn('id="authRetryBtn"', html)

    def test_local_and_staging_keep_their_invitation_google_and_signup_flows(self):
        before = (ROOT / 'index.html').read_bytes()
        staging_html = staging.render_html(self.source, {
            'environment': 'STAGING', 'site_url': staging.SITE_URL,
            'supabase_url': 'https://abcdefghijklmnopqrst.supabase.co',
            'confirmed_project_ref': 'abcdefghijklmnopqrst',
            'supabase_publishable_key': 'sb_publishable_SYNTHETIC_STAGING_ONLY_1234567890',
        })
        for html in [self.source, staging_html]:
            for entry in ['現在、新規登録は招待制です', '新規登録には招待が必要です',
                          'id="authGoogleBtn"', 'id="authSwitchBtn"', 'client.auth.signUp(',
                          'client.auth.signInWithOAuth(', 'provider: "google"', 'detectSessionInUrl: true']:
                self.assertIn(entry, html)
        self.assertEqual((ROOT / 'index.html').read_bytes(), before)

    def test_generated_auth_sdk_calls_are_limited_to_the_password_session_lifecycle(self):
        html = self.files['index.html'].decode()
        self.assertEqual(set(re.findall(r'client\.auth\.(\w+)\s*\(', html)), {
            'signInWithPassword', 'signOut', 'getSession', 'getUser', 'onAuthStateChange'})
        self.assertEqual(html.count('client.auth.signInWithPassword(credentials)'), 1)
        for entry in ['linkIdentity(', 'unlinkIdentity(', 'emailRedirectUrl(', 'googleAttempt',
                      'authGoogleBtn', 'authSwitchBtn', 'authPasswordConfirm']:
            self.assertNotIn(entry, html)

    def test_reintroduced_signup_oauth_or_registration_copy_stops_generation(self):
        for name in ['index.html', 'assets/profile-image.js']:
            for entry in ['client.auth.signUp({})', 'client.auth.signInWithOAuth({})', '/auth/v1/signup',
                          '/auth/v1/authorize', 'authGoogleBtn', 'authSwitchBtn', 'Googleでログイン',
                          'メールアドレスで新規登録', '招待が必要です']:
                files = dict(self.files)
                files[name] += ('\n/* ' + entry + ' */').encode()
                with self.subTest(name=name, entry=entry), self.assertRaises(pages.BuildError):
                    production.validate_files(files, self.config)
        files = dict(self.files)
        files['index.html'] = files['index.html'].replace(b'<h2 id="authTitle">',
                                                          '<p>アカウントを作成</p><h2 id="authTitle">'.encode())
        with self.assertRaises(pages.BuildError):
            production.validate_files(files, self.config)
        for entry in ['client.auth.signInWithPassword(credentials)', 'client.auth.onAuthStateChange(',
                      'detectSessionInUrl: false', 'id="authSubmitBtn"']:
            files = dict(self.files)
            files['index.html'] = files['index.html'].replace(entry.encode(), b'missing')
            with self.subTest(missing=entry), self.assertRaises(pages.BuildError):
                production.validate_files(files, self.config)

    def test_missing_or_duplicated_auth_policy_boundaries_stop_generation(self):
        for anchor in ['              <div id="authConfirmField"', '              <p class="auth-divider">',
                       '        function setMode(signup) {', '        googleButton.addEventListener("click",',
                       '          if (signupMode && password.value.length']:
            for source in [self.source.replace(anchor, 'changed', 1), self.source + '\n' + anchor]:
                with self.subTest(anchor=anchor), self.assertRaises(pages.BuildError):
                    production.render_html(source, self.config)

    def test_normal_save_edit_delete_load_search_and_profile_implementations_are_preserved(self):
        html = self.files['index.html'].decode()
        blocks = [
            ('        // BEGIN new movie Supabase RPC save', '        // END new movie Supabase RPC save'),
            ('        // BEGIN edited movie Supabase RPC', '        // END edited movie Supabase update'),
            ('        // BEGIN deleted movie Supabase RPC', '        // END deleted movie Supabase RPC'),
            ('        // BEGIN authoritative Supabase movie list loading', '        // END authoritative Supabase movie list loading'),
            ('        async function saveProfileDisplayName(', '        function applySession('),
            ('        authenticatedTmdbRequest = async', '        async function initializeAuth('),
            ('        logout.addEventListener(', '        authenticatedTmdbRequest = async'),
        ]
        for start, end in blocks:
            expected = self.source[self.source.index(start):self.source.index(end)]
            actual = html[html.index(start):html.index(end)]
            self.assertEqual(actual, expected, start)
        self.assertIn('const checkSupabaseSyncDiff = async function', html)
        self.assertIn('const initializeSupabaseSyncMetadata = async function', html)
        self.assertIn('const result = await initializeSupabaseSyncMetadata();', html)

    def test_client_creation_requires_exact_production_location(self):
        html = self.files['index.html'].decode()
        self.assertNotIn('googleRedirectUrl()', html)
        self.assertNotIn('emailRedirectUrl()', html)
        self.assertLess(html.index('if (!productionLocationAllowed())'), html.index('client = window.supabase.createClient'))
        self.assertIn('location.origin === configured.origin', html)

    def test_asset_versions_follow_content_and_asset_bytes_are_unchanged(self):
        html = self.files['index.html'].decode()
        for name, data in self.files.items():
            if name != 'index.html': self.assertEqual(data, (ROOT / name).read_bytes())
            if name.endswith(('.css', '.js')):
                self.assertIn(name + '?v=' + hashlib.sha256(data).hexdigest()[:16], html)

    def test_wrong_hosts_local_addresses_staging_or_unexpected_rpc_are_rejected(self):
        for value in ['http://localhost:8000/', 'http://127.0.0.1:54321/', 'http://[::1]/',
                      'http://192.168.0.1/', 'http://10.1.2.3/', 'http://172.31.1.1/', 'file:///tmp/app',
                      'https://otherprojectabcdefgh.supabase.co/', 'https://movie-log-staging-noko.pages.dev/',
                      'ghyzmaggkjppxjahkuvj', 'restore_movie_logs_from_backup', 'window.runSupabaseRlsTest']:
            files = dict(self.files); files['index.html'] += ('\n<!-- ' + value + ' -->').encode()
            with self.subTest(kind=value[:12]), self.assertRaises(pages.BuildError): production.validate_files(files, self.config)
        files = dict(self.files); files['index.html'] = files['index.html'].replace(b'create_movie_log_with_series_order', b'unknown_write_rpc')
        with self.assertRaises(pages.BuildError): production.validate_files(files, self.config)

    def test_config_constants_cannot_drift_even_with_the_right_host(self):
        for old, new in [('/functions/v1/tmdb-v2', '/functions/v1/tmdb'), (production.SITE_URL, production.SITE_URL + 'preview/'),
                         (self.config['supabase_publishable_key'], 'sb_publishable_OTHER_SYNTHETIC_ONLY_123456')]:
            files = dict(self.files); files['index.html'] = files['index.html'].replace(old.encode(), new.encode())
            with self.assertRaises(pages.BuildError): production.validate_files(files, self.config)

    def test_an_extra_public_key_in_any_shipped_asset_is_rejected(self):
        other_key = b"sb_publishable_OTHER_PROJECT_ONLY_1234567890"
        for name in ["index.html", "assets/profile-image.js", "assets/paper-attached.webp"]:
            with self.subTest(name=name), self.assertRaises(pages.BuildError) as caught:
                production.validate_files({**self.files, name: self.files[name] + b" " + other_key}, self.config)
            self.assertNotIn(other_key.decode(), str(caught.exception))

    def test_secret_shapes_fail_without_exposing_values(self):
        values = ['sb_secret_SYNTHETIC_ONLY_1234567890', 'eyJfakeheader.fakepayload123.fakesignature123',
                  'GOCSPX-SYNTHETIC_ONLY_123456', 'const clientSecret = "SYNTHETIC_PRIVATE";',
                  'const TMDB_ACCESS_TOKEN = "SYNTHETIC_PRIVATE";', 'const refresh_token = "SYNTHETIC_PRIVATE";',
                  '"Authorization": "Bearer SYNTHETIC_PRIVATE_TOKEN"', '-----BEGIN PRIVATE KEY-----',
                  'postgresql://synthetic.invalid/db', '"' + 'abcdef12' * 4 + '"']
        for value in values:
            files = dict(self.files); files['assets/profile-image.js'] += ('\n' + value).encode()
            with self.subTest(kind=value[:10]), self.assertRaises(pages.BuildError) as caught:
                production.validate_files(files, self.config)
            self.assertNotIn(value, str(caught.exception))

    def test_syntax_check_never_executes_application_code_and_syntax_errors_fail(self):
        files = dict(self.files); sentinel = self.base / 'must-not-exist'
        files['assets/profile-image.js'] += ('\nrequire("fs").writeFileSync(' + json.dumps(str(sentinel)) + ', "unsafe");').encode()
        production.check_javascript(files); self.assertFalse(sentinel.exists())
        files['assets/profile-image.js'] += b'\nfunction ('
        with self.assertRaises(pages.BuildError): production.validate_files(files, self.config)

    def test_node_missing_or_failed_check_stops_without_exposing_script(self):
        with patch.object(production.shutil, 'which', return_value=None), self.assertRaises(pages.BuildError):
            production.check_javascript(self.files)
        with patch.object(production.subprocess, 'run', return_value=subprocess.CompletedProcess([], 1, b'', b'SYNTHETIC_PRIVATE')):
            with self.assertRaises(pages.BuildError) as caught: production.check_javascript(self.files)
            self.assertNotIn('SYNTHETIC_PRIVATE', str(caught.exception))

    def test_changed_missing_or_duplicate_source_boundaries_fail(self):
        for old in ['// END JSON backup Supabase restore', '// END temporary Supabase RLS test',
                    '// END manual remaining movies Supabase copy', 'function emailRedirectUrl()',
                    'id="backupRestoreBtn"', 'id="backupFileInput"', 'function prepareBackupMoviesForRestore(backup)']:
            with self.subTest(anchor=old), self.assertRaises(pages.BuildError):
                production.render_html(self.source.replace(old, 'changed', 1), self.config)
        with self.assertRaises(pages.BuildError):
            production.render_html(self.source + '\nconst projectUrl = "https://example.invalid";', self.config)

    def test_build_verify_only_keep_sources_and_never_publish_development_or_private_files(self):
        protected = ['index.html', 'scripts/build_pages.py', 'scripts/build_staging.py', '.github/workflows/pages.yml',
                     'AGENTS.md', '.codex/config.toml', 'deploy/staging.local.json']
        before = {n: hashlib.sha256((ROOT / n).read_bytes()).digest() for n in protected if (ROOT / n).exists()}
        files, _ = production.build(ROOT, self.output, self.config); pages.verify_output(self.output, files)
        self.assertEqual(set(files), production.PUBLIC_PATHS)
        config = self.base / 'config.json'; config.write_text(json.dumps(self.config))
        with contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(production.main(['--config', str(config), '--output', str(self.output), '--verify-only']), 0)
        self.assertEqual(before, {n: hashlib.sha256((ROOT / n).read_bytes()).digest() for n in before})

    def test_nonempty_linked_and_repository_output_are_rejected_without_overwriting(self):
        self.output.mkdir(); sentinel = self.output / 'keep'; sentinel.write_text('keep')
        alias = self.base / 'alias'; alias.symlink_to(self.output, target_is_directory=True)
        for output in [self.output, alias, ROOT / 'production-must-not-create']:
            with self.assertRaises(pages.BuildError): production.build(ROOT, output, self.config)
        self.assertEqual(sentinel.read_text(), 'keep'); self.assertFalse((ROOT / 'production-must-not-create').exists())

    def test_unreviewed_file_missing_file_and_tampering_fail_verification(self):
        files, _ = production.build(ROOT, self.output, self.config)
        extra = self.output / '.env'; extra.write_text('synthetic')
        with self.assertRaises(pages.BuildError): pages.verify_output(self.output, files)
        extra.unlink(); target = self.output / 'index.html'; target.write_bytes(target.read_bytes() + b'\n')
        with self.assertRaises(pages.BuildError): pages.verify_output(self.output, files)
        target.unlink()
        with self.assertRaises(pages.BuildError): pages.verify_output(self.output, files)
        for name in ['.env', 'restore.sql', 'deploy/production.local.json', 'tools/staging-restore/append.py']:
            invalid = dict(self.files); invalid[name] = b'synthetic'
            with self.assertRaises(pages.BuildError): production.validate_files(invalid, self.config)

    @unittest.skipUnless(hasattr(os, "mkfifo"), "Unix named pipe required")
    def test_verification_rejects_special_files_in_upload_directory(self):
        production.build(ROOT, self.output, self.config)
        os.mkfifo(self.output / "unexpected-pipe")
        with self.assertRaises(pages.BuildError):
            production.verify_output(self.output, self.files)

    def test_cli_success_failure_and_invalid_args_do_not_echo_keys(self):
        config = self.base / 'config.json'; config.write_text(json.dumps(self.config)); output = io.StringIO()
        with contextlib.redirect_stdout(output), contextlib.redirect_stderr(output):
            self.assertEqual(production.main(['--config', str(config), '--output', str(self.output)]), 0)
            self.assertEqual(production.main(['--config', str(config), '--output', str(self.output), '--verify-only']), 0)
            with self.assertRaises(SystemExit): production.main(['--secret', 'SYNTHETIC_PRIVATE'])
        self.assertNotIn(self.config['supabase_publishable_key'], output.getvalue()); self.assertNotIn('SYNTHETIC_PRIVATE', output.getvalue())

    def test_generated_auth_and_owner_loader_in_node_without_a_browser_or_network(self):
        path = self.base / 'index.html'; path.write_bytes(self.files['index.html'])
        result = subprocess.run(['node', str(ROOT / 'tests/production/runtime.cjs'), str(path)],
                                cwd=ROOT, capture_output=True, text=True, timeout=45)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertRegex(result.stdout, r'(?:#|ℹ)\s+pass [1-9]\d*\b')

    def test_generated_request_deadlines_without_network(self):
        path = self.base / 'index.html'; path.write_bytes(self.files['index.html'])
        result = subprocess.run(['node', str(ROOT / 'tests/production/deadline.cjs'), str(path)],
                                cwd=ROOT, capture_output=True, text=True, timeout=20)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    def test_existing_movie_field_round_trip_contract(self):
        path = self.base / 'index.html'; path.write_bytes(self.files['index.html'])
        result = subprocess.run(['node', str(ROOT / 'tests/production/movie-contract.cjs'), str(path)],
                                cwd=ROOT, capture_output=True, text=True, timeout=20)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    def test_external_integrity_and_execution_policy_are_enforced(self):
        html = self.files['index.html'].decode()
        self.assertNotIn("'unsafe-inline'", html)
        self.assertNotIn("'unsafe-eval'", html)
        self.assertIn("script-src-attr 'unsafe-hashes'", html)
        for url, digest in production.EXTERNAL_SCRIPTS.items():
            self.assertIn('src="' + url + '" integrity="' + digest + '" crossorigin="anonymous"', html)
            altered = html.replace(digest, 'sha384-unreviewed')
            with self.assertRaises(pages.BuildError):
                production.validate_files(dict(self.files, **{'index.html': altered.encode()}), self.config)
        altered = html.replace('toggleFormFavorite()', 'unreviewedHandler()')
        with self.assertRaises(pages.BuildError):
            production.validate_files(dict(self.files, **{'index.html': altered.encode()}), self.config)
        altered = html.replace('MOVIE_REQUEST_TIMEOUT_MS = 30000', 'MOVIE_REQUEST_TIMEOUT_MS = 30001')
        with self.assertRaises(pages.BuildError):
            production.validate_files(dict(self.files, **{'index.html': altered.encode()}), self.config)
        policy = production.execution_policy(html)
        altered = html.replace(policy, "script-src 'unsafe-inline'") + '<!-- ' + policy + ' -->'
        with self.assertRaises(pages.BuildError):
            production.validate_files(dict(self.files, **{'index.html': altered.encode()}), self.config)
        for name in production.LOCAL_SCRIPT_INTEGRITY:
            altered_files = dict(self.files)
            altered_files[name] += b'\n/* unreviewed change */'
            with self.assertRaises(pages.BuildError):
                production.validate_files(altered_files, self.config)


if __name__ == '__main__':
    unittest.main()
