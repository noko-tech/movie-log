"""Offline tests for the complete generated invitation candidate."""
import hashlib
import contextlib
import io
import os
import tempfile
import importlib.util
from pathlib import Path
import re
import sys
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / 'scripts'))
import build_production as production
import build_pages as pages

class InvitationIntegrationTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.config = {'environment': 'PRODUCTION', 'site_url': production.SITE_URL,
            'supabase_url': production.SUPABASE_URL, 'confirmed_project_ref': production.PROJECT_REF,
            'supabase_publishable_key': 'sb_publishable_SYNTHETIC_PRODUCTION_ONLY_1234567890'}
        cls.key = '0x4AAAAAAAAAAAAAAAAAAAAA'
        cls.files, _ = production.invitation_files(ROOT, cls.config, cls.key)
        cls.html = cls.files['index.html'].decode()

    def test_full_site_contains_all_reachable_controls_and_no_google_login(self):
        for item in ['authInviteSwitch', 'authInviteCode', 'authInviteCaptcha', 'authInviteNotice',
                     'managedInvitePasswordForm', 'authRecoveryPanel', 'passwordRecoveryVerify',
                     "type: 'recovery'", "action: 'managed-invite'", '/functions/v1/managed-invite']:
            self.assertIn(item, self.html)
        for forbidden in ['signInWithOAuth', 'authGoogleBtn', 'ghyzmaggkjppxjahkuvj', '.pages.dev',
                          'registration_ticket', 'signup-ticket', '.signUp(', 'authResendForm']:
            self.assertNotIn(forbidden, self.html)

    def test_missing_or_dummy_or_secret_key_is_rejected(self):
        for key in ['', '1x00000000000000000000AA', 'sb_secret_abcdefghijklmnopqrstuvwxyz', 'SYNTHETIC_SITE_KEY_123456']:
            with self.subTest(key='suppressed'):
                with self.assertRaises(pages.BuildError):
                    production.invitation_files(ROOT, self.config, key)

    def test_exact_public_file_set_security_policy_and_source_hosts(self):
        self.assertEqual(set(self.files), production.PUBLIC_PATHS)
        self.assertIn('https://challenges.cloudflare.com', self.html)
        csp = re.search(r'<meta http-equiv="Content-Security-Policy" content="([^"]+)"', self.html).group(1)
        self.assertNotIn("'unsafe-inline'", csp)
        self.assertNotIn("'unsafe-eval'", csp)
        self.assertIn("frame-src https://challenges.cloudflare.com", csp)
        self.assertIn('https://saxbjwyjwshpsiiamoes.supabase.co', csp)
        self.assertEqual(self.html.count(self.key), 1)

    def test_actions_invitation_build_requires_public_key_and_round_trips(self):
        digest = hashlib.sha256(self.config['supabase_publishable_key'].encode()).hexdigest()
        with tempfile.TemporaryDirectory(prefix='movie-log-invitation-test-') as directory:
            output = str(Path(directory) / 'site')
            args = ['--github-actions', '--invite', '--output', output]
            quiet = io.StringIO()
            with patch.object(production, 'ACTIONS_KEY_SHA256', digest), \
                 patch.dict(os.environ, {'MOVIE_LOG_PRODUCTION_PUBLISHABLE_KEY': self.config['supabase_publishable_key'],
                                         'MOVIE_LOG_PRODUCTION_TURNSTILE_SITE_KEY': self.key}), \
                 contextlib.redirect_stdout(quiet), contextlib.redirect_stderr(quiet):
                self.assertEqual(production.main(args), 0)
                self.assertEqual(production.main(args + ['--verify-only']), 0)
                self.assertNotIn(self.key, quiet.getvalue())
            with patch.object(production, 'ACTIONS_KEY_SHA256', digest), \
                 patch.dict(os.environ, {'MOVIE_LOG_PRODUCTION_PUBLISHABLE_KEY': self.config['supabase_publishable_key'], 'MOVIE_LOG_PRODUCTION_TURNSTILE_SITE_KEY': ''}), \
                 contextlib.redirect_stdout(quiet), contextlib.redirect_stderr(quiet):
                self.assertEqual(production.main(args + ['--verify-only']), 1)

    def test_actions_key_and_invitation_checks_are_wired(self):
        workflow = (ROOT / '.github/workflows/pages.yml').read_text()
        self.assertIn('MOVIE_LOG_PRODUCTION_TURNSTILE_SITE_KEY', workflow)
        self.assertIn('node --test production-invite/tests/*.test.mjs', workflow)
        self.assertEqual(workflow.count('--github-actions --invite --output'), 2)
        self.assertNotIn('push:', workflow)

if __name__ == '__main__':
    unittest.main()
