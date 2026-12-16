"""Invitation candidate renderer; no network, no deployment or secret stores."""
import hashlib
import re
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import integrate

# Fingerprint of the known STAGING public site key, never the key itself.
STAGING_SITE_KEY_SHA256 = "a3f7683f5c5229d6514105d0b5d3ad9b4963049bc3319cfde0dd957640f11138"


def build_invitation_files(source, config, site_key, production, pages):
    if not re.fullmatch(r'[A-Za-z0-9_-]{20,64}', site_key or ''):
        raise pages.BuildError('Production Turnstile public site key required')
    if re.search(r'SYNTHETIC|PLACEHOLDER|DO-NOT-DEPLOY|^sb_secret_|^[123]x0{16,}[A-Z]{2}$', site_key, re.I):
        raise pages.BuildError('Turnstile test key rejected')
    if hashlib.sha256(site_key.encode('ascii')).hexdigest() == STAGING_SITE_KEY_SHA256:
        raise pages.BuildError('STAGING Turnstile site key rejected')
    files, ignored = production.public_files(source, config)
    html = files['index.html'].decode('utf-8')
    try:
        html = integrate.integrate(html, site_key)
    except ValueError as error:
        raise pages.BuildError(str(error)) from None
    policy = production.execution_policy(html).replace("script-src 'self' ", "script-src 'self' https://challenges.cloudflare.com ", 1)
    csp = ("connect-src " + production.SUPABASE_URL + " wss://" + production.PROJECT_REF +
           ".supabase.co https://challenges.cloudflare.com; frame-src https://challenges.cloudflare.com; "
           "object-src 'none'; base-uri 'self'; " + policy)
    html, count = re.subn(r'(<meta http-equiv="Content-Security-Policy" content=")[^"]*(">)',
                          lambda match: match[1] + csp + match[2], html)
    if count != 1 or "'unsafe-inline'" in csp or "'unsafe-eval'" in csp:
        raise pages.BuildError('Unexpected invitation content security policy')
    files['index.html'] = html.encode('utf-8')
    expected_key = config['supabase_publishable_key'].encode('ascii')
    for path, data in files.items():
        if any(key != expected_key for key in re.findall(rb'sb_publishable_[A-Za-z0-9_-]+', data)):
            raise pages.BuildError('Unexpected publishable key in invitation candidate')
        if production.LOCAL_PATTERN.search(data) or re.search(rb'ghyzmaggkjppxjahkuvj|\.pages\.dev|STAGING', data, re.I):
            raise pages.BuildError('Other environment found in candidate')
        if any(re.search(pattern, data, re.I) for pattern in [*pages.SECRET_PATTERNS.values(), *production.EXTRA_SECRETS]):
            raise pages.BuildError('Candidate contains a possible secret')
        if any(name.encode() in data for name in production.FORBIDDEN_NAMES):
            raise pages.BuildError('Candidate contains restricted development functions')
        if path.endswith(('.html', '.js')) and re.search(r'signInWithOAuth|signInWithIdToken|authGoogleBtn|google_invite_private', data.decode('utf-8'), re.I):
            raise pages.BuildError('External login remains forbidden')
    if re.search(r'signup-ticket|registration_ticket|\.signUp\(', html):
        raise pages.BuildError('Retired registration flow in production bundle')
    for required in ['id="authInviteCode"', 'managedInvitePasswordForm', 'id="authRecoveryPanel"',
                     "action: 'managed-invite'", "type: 'recovery'", 'client.auth.signInWithPassword(credentials)',
                     'client.auth.signOut({ scope: "local" })']:
        if required not in html:
            raise pages.BuildError('Required invitation control is missing')
    if set(files) != production.PUBLIC_PATHS:
        raise pages.BuildError('Production file list changed')
    production.check_javascript(files)
    return files, ignored
