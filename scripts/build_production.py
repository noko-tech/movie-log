"""Offline production renderer. Reads public settings; never connects or deploys."""

import argparse
import base64
import hashlib
import json
import importlib.util
import os
import re
import shutil
import subprocess
import sys
from html.parser import HTMLParser
from pathlib import Path

import build_pages as pages

PROJECT_REF = "saxbjwyjwshpsiiamoes"
SUPABASE_URL = "https://" + PROJECT_REF + ".supabase.co"
SITE_URL = "https://noko-tech.github.io/movie-log/"
# Check the repository Secret against the reviewed production key, even on a clean runner.
ACTIONS_KEY_SHA256 = "2c964a15ccd8d74c446eb1f81f34a9bc38e8091ecf84a5250d98ce54207a9b9a"
DISABLED_AUTH = re.compile(
    r"\b(?:signUp|signInWithOAuth|signInWithIdToken|linkIdentity|signupMode|googleAttempt|"
    r"authGoogleBtn|authGoogleLabel|authSwitchBtn|authConfirmField|authPasswordConfirm|"
    r"googleRedirectUrl|emailRedirectTo|google_invite_private|before_user_created)\b"
    r"|/auth/v1/(?:signup|authorize)\b|auth-(?:google|invite)-note|招待|新規登録はこちら|"
    r"メールアドレスで新規登録|Googleでログイン|Googleログイン|Googleアカウントで新規登録|CREATE ACCOUNT|SIGN UP",
    re.IGNORECASE)
CONFIG_KEYS = {"environment", "site_url", "supabase_url", "supabase_publishable_key", "confirmed_project_ref"}
PUBLIC_PATHS = {
    "index.html", "assets/login-newspaper-mobile-frame.png", "assets/lucide-LICENSE.txt",
    "assets/movie-log-filmstrip-no-image.svg", "assets/paper-attached.webp",
    "assets/paper-header-repaired.png", "assets/paper-natural-1920.webp",
    "assets/paper-tone-preview.png", "assets/watchtime-line2.png",
    "assets/ヴィンテージ映画新聞コラージュ枠.png", "assets/profile-image.css",
    "assets/profile-image.js", "assets/profile-image-processing.js",
    "assets/tailwind-3.4.17.js", "assets/tailwind-LICENSE.txt",
    "assets/tmdb-logo.svg",
}
REMOVED_BLOCKS = (
    ("JSON backup Supabase restore (explicit complete replacement only)", "JSON backup Supabase restore"),
    ("temporary Supabase RLS test (manual execution only)", "temporary Supabase RLS test"),
    ("manual read-only Supabase migration check", "manual read-only Supabase migration check"),
    ("manual single movie Supabase copy (localStorage remains unchanged)", "manual single movie Supabase copy"),
    ("manual remaining movies Supabase copy (sequential, localStorage unchanged)", "manual remaining movies Supabase copy"),
    ("manual read-only Supabase migration verification", "manual read-only Supabase migration verification"),
    ("manual read-only Supabase restore preview", "manual read-only Supabase restore preview"),
    ("manual Supabase restore into empty localStorage only", "manual Supabase restore into empty localStorage only"),
)
FORBIDDEN_NAMES = (
    "backupRestoreBtn", "backupFileInput", "restoreBackup", "getBackupRestoreSession",
    "prepareBackupMoviesForRestore", "restore_movie_logs_from_backup", "runSupabaseRlsTest",
    "checkSupabaseMigrationReady", "migrateOneMovieToSupabase", "migrateRemainingMoviesToSupabase",
    "verifySupabaseMigration", "previewSupabaseRestore", "restoreMoviesFromSupabase",
    "autoRestoreMoviesIfEmpty", "window.checkSupabaseSyncDiff", "window.initializeSupabaseSyncMetadata",
)
LOCAL_PATTERN = re.compile(
    rb"localhost|host\.docker\.internal|127(?:\.[0-9]{1,3}){3}|0\.0\.0\.0|\[::1\]|"
    rb"192\.168\.[0-9.]+|10\.[0-9]+\.[0-9]+\.[0-9]+|172\.(?:1[6-9]|2[0-9]|3[01])\.[0-9.]+|file://", re.I)
EXTRA_SECRETS = (
    rb"\b(?:GOCSPX-[A-Za-z0-9_-]+|ya29\.[A-Za-z0-9_.-]+|AIza[A-Za-z0-9_-]{20,})",
    rb"(?:client[_-]?secret|TMDB_(?:ACCESS_TOKEN|API_KEY)|SUPABASE_(?:SERVICE_ROLE_KEY|SECRET_KEY))"
    rb"[\"']?\s*[:=]\s*[\"'][^\"']+[\"']",
    rb"(?<![A-Za-z0-9_-])(?:access_token|refresh_token|password)[\"']?\s*[:=]\s*[\"'][A-Za-z0-9_.-]{8,}[\"']",
    rb"[\"']Bearer [A-Za-z0-9_.-]{16,}[\"']",
)
RPC_NAMES = {"create_movie_log_with_series_order", "update_movie_log_with_series_order", "delete_movie_log_with_series_order"}

# Reviewed public CDN bytes; changes require an explicit dependency review.
EXTERNAL_SCRIPTS = {
    "https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.117.2/dist/umd/supabase.js": "sha384-Rj26LVGvoeRVR6+mwQmFfcR3QOBEwT+ZmuCWpuiqeTzJpCs0ER4ITAWGb4Hiy3Ok",
}
LOCAL_SCRIPT_INTEGRITY = {"assets/tailwind-3.4.17.js": "sha384-igm5BeiBt36UU4gqwWS7imYmelpTsZlQ45FZf+XBn9MuJbn4nQr7yx1yFydocC/K"}
INLINE_HANDLERS = {"toggleFormFavorite()", "usePosterFallback(this)"}


def execution_policy(html):
    scripts = re.findall(r'<script\b([^>]*)>([\s\S]*?)</script>', html)
    inline = []
    external = {}
    local_pins = {}
    for attrs, body in scripts:
        src = re.search(r'\bsrc="([^"]+)"', attrs)
        if src:
            if src[1].startswith("https://"):
                integrity = re.search(r'\bintegrity="([^"]+)"', attrs)
                if not integrity or 'crossorigin="anonymous"' not in attrs:
                    raise pages.BuildError("External scripts require reviewed integrity and anonymous CORS")
                if src[1] in external:
                    raise pages.BuildError("Duplicate external program")
                external[src[1]] = integrity[1]
            elif src[1].split("?")[0] in LOCAL_SCRIPT_INTEGRITY:
                integrity = re.search(r'\bintegrity="([^\"]+)"', attrs)
                local_pins[src[1].split("?")[0]] = integrity[1] if integrity else None
        elif body.strip():
            inline.append("'sha256-" + base64.b64encode(hashlib.sha256(body.encode()).digest()).decode() + "'")
    if external != EXTERNAL_SCRIPTS or local_pins != LOCAL_SCRIPT_INTEGRITY:
        raise pages.BuildError("Unexpected external program or integrity; dependency review required")
    handlers = set(re.findall(r'\bon\w+="([^"]+)"', html))
    if handlers != INLINE_HANDLERS:
        raise pages.BuildError("Inline event handlers changed; execution policy review required")
    handler_hashes = ["'sha256-" + base64.b64encode(hashlib.sha256(h.encode()).digest()).decode() + "'" for h in sorted(handlers)]
    return ("script-src 'self' " + " ".join(EXTERNAL_SCRIPTS) + " " + " ".join(inline) +
            " 'unsafe-hashes' " + " ".join(handler_hashes) +
            "; script-src-attr 'unsafe-hashes' " + " ".join(handler_hashes) +
            "; worker-src 'none'; form-action 'self'")


def restrict_execution(html):
    return replace_once(html, "base-uri 'self'\">", "base-uri 'self'; " + execution_policy(html) + '\">')


def config_values(config):
    if (not isinstance(config, dict) or set(config) != CONFIG_KEYS
            or any(type(v) is not str for v in config.values())
            or config["environment"] != "PRODUCTION" or config["site_url"] != SITE_URL
            or config["supabase_url"] != SUPABASE_URL or config["confirmed_project_ref"] != PROJECT_REF):
        raise pages.BuildError("Use the exact, manually confirmed production configuration")
    if not re.fullmatch(r"sb_publishable_[A-Za-z0-9_-]{16,200}", config["supabase_publishable_key"]):
        raise pages.BuildError("A confirmed production publishable key is required; no fallback is used")
    return dict(config)


def unique_object(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise pages.BuildError("Duplicate public configuration fields are rejected")
        result[key] = value
    return result


def load_config(path):
    path = Path(path)
    if path.is_symlink() or not path.is_file() or path.stat().st_nlink != 1 or path.stat().st_size > 8192:
        raise pages.BuildError("Use a small regular production public configuration file")
    try:
        return config_values(json.loads(path.read_text(encoding="utf-8"), object_pairs_hook=unique_object))
    except (OSError, ValueError, UnicodeError):
        raise pages.BuildError("Invalid production public configuration; values suppressed") from None


def load_actions_config():
    config = config_values({
        "environment": "PRODUCTION",
        "site_url": SITE_URL,
        "supabase_url": SUPABASE_URL,
        "confirmed_project_ref": PROJECT_REF,
        "supabase_publishable_key": os.environ.get("MOVIE_LOG_PRODUCTION_PUBLISHABLE_KEY", ""),
    })
    key = config["supabase_publishable_key"]
    if hashlib.sha256(key.encode("ascii")).hexdigest() != ACTIONS_KEY_SHA256:
        raise pages.BuildError("The Actions publishable key does not match the reviewed production key")
    return config


def replace_once(source, old, new):
    if source.count(old) != 1:
        raise pages.BuildError("Source boundary changed; review production rendering")
    return source.replace(old, new, 1)


def cut_between(source, start, end, replacement="", include_end=True):
    if source.count(start) != 1 or source.count(end) != 1:
        raise pages.BuildError("Source block changed; review production rendering")
    first, last = source.index(start), source.index(end)
    if last <= first:
        raise pages.BuildError("Invalid production source block order")
    return source[:first] + replacement + source[last + (len(end) if include_end else 0):]


def assignment(source, name, value):
    pattern = r'(const ' + re.escape(name) + r' = )"[^"\n]*";'
    result, count = re.subn(pattern, lambda m: m[1] + json.dumps(value) + ";", source)
    if count != 1:
        raise pages.BuildError("Expected one reviewed connection setting")
    return result


def remove_control(source, tag, element_id):
    pattern = r'(?m)^[ \t]*<' + tag + r'\b(?=[^>]*\bid="' + element_id + r'")[^>]*>'
    if tag != "input":
        pattern += r'[\s\S]*?</' + tag + r'>'
    pattern += r'[ \t]*\n'
    result, count = re.subn(pattern, "", source)
    if count != 1:
        raise pages.BuildError("Backup restore control changed; review before building")
    return result


def render_password_login(source):
    """Remove signup and provider controls and handlers from the production artifact."""
    # The retry control shares auth-switch CSS. Keep it and both password visibility states.
    for start, keep in [
        ('      /* LOGINの下影4px', '      #authView button:focus-visible {\n        outline:'),
        ('              <div id="authConfirmField"', '              <button id="authSubmitBtn"'),
        ('              <p class="auth-divider">', '            </form>\n            <p id="authMessage"'),
        ('        document\n          .getElementById("authSwitchBtn")', '        const observer = new MutationObserver(reset);'),
        ('        const switchButton = document.getElementById("authSwitchBtn");', '        const message = document.getElementById("authMessage");'),
        ('        let googlePending = false;', '        // BEGIN new movie Supabase RPC save'),
        ('        function setMode(signup) {', '        function setBusy(value) {'),
        ('          if (error?.code === "weak_password")', '          if (!error?.status || error.status >= 500)'),
        ('        googleButton.addEventListener("click",', '        document\n          .getElementById("authRetryBtn")'),
        ('          if (signupMode && password.value.length', '          const credentials = {'),
    ]:
        source = cut_between(source, start, keep, include_end=False)

    for old, new in [
        ('        #authView .auth-google,\n        #authView .auth-divider {\n'
         '          width: 76%;\n          min-width: 180px;\n        }\n', ''),
        (', #authSwitchBtn, #authRetryBtn', ', #authRetryBtn'),
        ('          const label =\n            input.id === "authPasswordConfirm"\n'
         '              ? "パスワード確認"\n              : "パスワード";', '          const label = "パスワード";'),
        ('        observer.observe(document.getElementById("authConfirmField"), {\n'
         '          attributes: true,\n          attributeFilter: ["hidden"],\n        });\n', ''),
        ('        const confirmPassword = document.getElementById("authPasswordConfirm");\n', ''),
        ('        let signupMode = false;\n', ''),
        ('            if (wasAuthenticated) setMode(false);', '''            if (wasAuthenticated) {
              password.value = "";
              showMessage();
            }'''),
        ('            confirmPassword.value = "";\n', ''),
        ('        function errorText(error, signup) {', '        function errorText(error) {'),
        ('          return signup\n            ? "登録できませんでした。メールアドレスとパスワードを確認してください。"\n'
         '            : "メールアドレスまたはパスワードが正しくありません。";',
         '          return "メールアドレスまたはパスワードが正しくありません。";'),
        ('          const error = hash.get("error") || query.get("error");\n', ''),
        ('          const returningFromGoogle = googleAttempt();\n', ''),
        ('            authReady = true;\n', ''),
        ('                detectSessionInUrl: true,', '                detectSessionInUrl: false,'),
    ]:
        source = replace_once(source, old, new)

    source = cut_between(source, '          submit.textContent =\n            value && !googlePending',
                         '          googleButton.setAttribute("aria-busy", String(googlePending));',
                         '          submit.textContent = value ? "PROCESSING..." : "LOGIN";')
    source = cut_between(source, '        function emailRedirectUrl() {', '        function authReturnError() {',
                         '''        function productionLocationAllowed() {
          const configured = new URL(siteUrl);
          return location.origin === configured.origin &&
            [configured.pathname, configured.pathname + "index.html"].includes(location.pathname);
        }

''', include_end=False)
    source = cut_between(source, '          if (error === "access_denied" && code === "provider_error")',
                         '        function clearAuthReturnError() {', '''          return "ログインを完了できませんでした。メールアドレスとパスワードでログインしてください。";
        }

''', include_end=False)
    source = cut_between(source, '            if (signup) {', '          } finally {\n            manualSignInPending = false;\n            setBusy(false);',
                         '''            const { data, error } = await client.auth.signInWithPassword(credentials);
            if (error) throw error;
            acceptSignedInSession(data.session, loginVersion);
          } catch (error) {
            showMessage(errorText(error));
            failedInput = password;
''', include_end=False)
    return cut_between(source, '            else if (returningFromGoogle && !data.session)',
                       '          } catch (error) {\n            applySession(null);', include_end=False)


def render_html(source, config):
    config = config_values(config)
    source = render_password_login(source)
    for name, value in {"projectUrl": SUPABASE_URL, "siteUrl": SITE_URL,
                        "publishableKey": config["supabase_publishable_key"],
                        "TMDB_FUNCTION_URL": SUPABASE_URL + "/functions/v1/tmdb-v2"}.items():
        source = assignment(source, name, value)
    source = replace_once(source, "<head>", '<head>\n    <meta name="movie-log-environment" content="PRODUCTION">\n'
                          '    <meta http-equiv="Content-Security-Policy" content="connect-src ' + SUPABASE_URL +
                          " wss://" + PROJECT_REF + ".supabase.co; object-src 'none'; base-uri 'self'\">")
    source = replace_once(source, "            client = window.supabase.createClient(projectUrl, publishableKey, {",
                          '            if (!productionLocationAllowed()) throw new Error("Unsupported production origin");\n'
                          "            client = window.supabase.createClient(projectUrl, publishableKey, {")
    for tag, element_id in [("button", "backupRestoreBtn"), ("input", "backupFileInput")]:
        source = remove_control(source, tag, element_id)
    source = cut_between(source, '        document\n          .getElementById("backupRestoreBtn")',
                         '          .addEventListener("change", restoreBackup);\n')
    source = cut_between(source, "      function prepareBackupMoviesForRestore(backup) {",
                         "      // ===================== 削除", include_end=False)
    for line in ["      let restoreBackupInSupabase = null;\n", "      let getBackupRestoreSession = null;\n",
                 "      let backupRestoreRunning = false;\n"]:
        source = replace_once(source, line, "")
    for start, end in REMOVED_BLOCKS:
        source = cut_between(source, "        // BEGIN " + start + "\n", "        // END " + end + "\n")
    source = cut_between(source, "        // BEGIN automatic first restore for authenticated empty localStorage\n",
                         "        // END automatic first restore for authenticated empty localStorage\n",
                         "        // Only authoritative session reads populate the local display cache.\n"
                         "        let autoRestoreSessionUserId = null;\n"
                         "        const autoRestoreScheduled = false, autoRestoreRunning = false, supabaseRestoreRunning = false;\n")
    # These two read-only/local-cache helpers remain necessary for normal saves.
    # Keep their implementation, but remove the development console entry points.
    for name in ["checkSupabaseSyncDiff", "initializeSupabaseSyncMetadata"]:
        source = replace_once(source, "window." + name + " = async function", "const " + name + " = async function")
        source = source.replace("window." + name, name)
    return source


class ScriptParser(HTMLParser):
    def __init__(self):
        super().__init__()
        self.scripts = []
        self.current = None

    def handle_starttag(self, tag, attrs):
        if tag == "script":
            attrs = dict(attrs)
            self.current = [] if "src" not in attrs and attrs.get("type", "") in {"", "module", "text/javascript"} else None

    def handle_data(self, data):
        if self.current is not None:
            self.current.append(data)

    def handle_endtag(self, tag):
        if tag == "script" and self.current is not None:
            self.scripts.append("".join(self.current))
            self.current = None


def check_javascript(files):
    node = shutil.which("node")
    if not node:
        raise pages.BuildError("Node.js is required for offline JavaScript syntax checks")
    parser = ScriptParser()
    parser.feed(files["index.html"].decode("utf-8"))
    scripts = parser.scripts + [data.decode("utf-8") for name, data in files.items() if name.endswith(".js")]
    if not parser.scripts:
        raise pages.BuildError("No inline application scripts found")
    for script in scripts:
        try:
            result = subprocess.run([node, "--check", "--input-type=module"], input=script.encode(),
                                    capture_output=True, timeout=20)
        except (OSError, subprocess.TimeoutExpired):
            raise pages.BuildError("Offline JavaScript syntax check unavailable; values suppressed") from None
        if result.returncode:
            raise pages.BuildError("Generated JavaScript syntax check failed; source values suppressed")


def version_assets(html, files):
    for name in sorted(files):
        if not name.endswith((".css", ".js")):
            continue
        version = hashlib.sha256(files[name]).hexdigest()[:16]
        pattern = re.escape(name) + r'(?:\?v=[A-Za-z0-9_-]+)?(?=["\'])'
        html, count = re.subn(pattern, name + "?v=" + version, html)
        if count != 1:
            raise pages.BuildError("Reviewed asset reference changed; review production cache versions")
    return html


def validate_files(files, config):
    config = config_values(config)
    expected_key = config["supabase_publishable_key"].encode("ascii")
    if set(files) != PUBLIC_PATHS:
        raise pages.BuildError("Production file list must contain only the 15 reviewed public files")
    for name, expected in LOCAL_SCRIPT_INTEGRITY.items():
        actual = "sha384-" + base64.b64encode(hashlib.sha384(files[name]).digest()).decode()
        if actual != expected:
            raise pages.BuildError("Vendored program bytes differ from the reviewed integrity")
    for data in files.values():
        if LOCAL_PATTERN.search(data) or re.search(rb"ghyzmaggkjppxjahkuvj|\.pages\.dev|STAGING", data, re.I):
            raise pages.BuildError("Production artifact contains a development or STAGING setting")
        if any(key != expected_key for key in re.findall(rb"sb_publishable_[A-Za-z0-9_-]+", data)):
            raise pages.BuildError("Production artifact contains an unexpected publishable key")
        if any(name.encode() in data for name in FORBIDDEN_NAMES):
            raise pages.BuildError("Production artifact contains a restore, migration or diagnostic entry point")
        for pattern in [*pages.SECRET_PATTERNS.values(), *EXTRA_SECRETS]:
            if re.search(pattern, data, re.I):
                raise pages.BuildError("Production artifact rejected: possible secret; values suppressed")
        for host in re.findall(rb"(?:https?|wss?)://([a-z0-9.-]+\.supabase\.(?:co|in))", data, re.I):
            if host.decode().lower() != PROJECT_REF + ".supabase.co":
                raise pages.BuildError("Production artifact contains another Supabase project")
    html = files["index.html"].decode("utf-8")
    # Movie creation uses 「新規登録」 and the profile editor can display a Google name.
    # Restrict account entry points in all shipped app code without removing those features.
    for name, data in files.items():
        if name.endswith((".html", ".js")) and DISABLED_AUTH.search(data.decode("utf-8")):
            raise pages.BuildError("Production contains a signup or external login entry point")
    login_view = re.search(r'<section\b[^>]*\bid="authView"[^>]*>(.*?)</section>', html, re.S)
    if not login_view or re.search(r'新規登録|アカウントを?作成|一般公開|招待|Google|sign[\s_-]*up', login_view[1], re.I):
        raise pages.BuildError("Production login view must offer existing email accounts only")
    for required in ('id="authForm"', 'id="authEmail"', 'id="authPassword"', 'id="authSubmitBtn"',
                     'client.auth.signInWithPassword(credentials)', 'client.auth.signOut({ scope: "local" })',
                     'client.auth.onAuthStateChange(', 'const { data, error } = await client.auth.getSession();',
                     'persistSession: true', 'autoRefreshToken: true', 'detectSessionInUrl: false'):
        if required not in html:
            raise pages.BuildError("Production password login or session lifecycle is missing")
    for name, value in {"projectUrl": SUPABASE_URL, "siteUrl": SITE_URL,
                        "publishableKey": config["supabase_publishable_key"],
                        "TMDB_FUNCTION_URL": SUPABASE_URL + "/functions/v1/tmdb-v2"}.items():
        matches = re.findall(r'const ' + name + r' = ("[^"\n]*");', html)
        if len(matches) != 1 or json.loads(matches[0]) != value:
            raise pages.BuildError("Production Auth, search and redirect settings do not match")
    if 'name="movie-log-environment" content="PRODUCTION"' not in html:
        raise pages.BuildError("Production environment marker missing")
    if not re.search(r'http-equiv="Content-Security-Policy" content="connect-src ' + re.escape(SUPABASE_URL) +
                     r" wss://" + PROJECT_REF + r"\.supabase.co; object-src 'none'; base-uri 'self'; ", html):
        raise pages.BuildError("Production connection restriction missing")
    if set(re.findall(r'client\.rpc\(\s*["\']([^"\']+)', html)) != RPC_NAMES:
        raise pages.BuildError("Unexpected or missing production movie RPC")
    expected_policy = execution_policy(html)
    expected_csp = ("connect-src " + SUPABASE_URL + " wss://" + PROJECT_REF +
                    ".supabase.co; object-src 'none'; base-uri 'self'; " + expected_policy)
    actual_csp = re.findall(r'<meta http-equiv="Content-Security-Policy" content="([^"]+)"', html)
    if actual_csp != [expected_csp] or "'unsafe-inline'" in expected_policy or "'unsafe-eval'" in expected_policy:
        raise pages.BuildError("Production execution restriction missing or weakened")
    check_javascript(files)


def public_files(source, config):
    source, config = Path(source).resolve(), config_values(config)
    files, ignored = pages.public_files(source)
    source_keys = re.findall(r'const publishableKey = "([^"\n]*)";', files["index.html"].decode("utf-8"))
    staging_config = source / "deploy/staging.local.json"
    if staging_config.exists() or staging_config.is_symlink():
        try:
            p = pages.regular_file(source, "deploy/staging.local.json")
            if p.stat().st_size > 8192:
                raise ValueError()
            known = json.loads(p.read_text(encoding="utf-8"), object_pairs_hook=unique_object)
            source_keys.append(known.get("supabase_publishable_key"))
        except (OSError, ValueError, AttributeError):
            raise pages.BuildError("Cannot check existing STAGING public-key separation; values suppressed") from None
    if config["supabase_publishable_key"] in source_keys:
        raise pages.BuildError("Production key must differ from known development and STAGING keys")
    files["index.html"] = restrict_execution(version_assets(render_html(files["index.html"].decode("utf-8"), config), files)).encode()
    validate_files(files, config)
    return files, ignored


def verify_output(output, files):
    pages.verify_output(output, files)
    # The Pages archive must not include sockets, FIFOs or device entries either.
    for path in Path(output).rglob("*"):
        if not path.is_file() and not path.is_dir():
            raise pages.BuildError("Production output contains a special file")


def invitation_files(source, config, site_key):
    module_path = Path(source) / "production-invite" / "build_candidate.py"
    spec = importlib.util.spec_from_file_location("movie_log_invitation_builder", module_path)
    if spec is None or spec.loader is None:
        raise pages.BuildError("Invitation builder unavailable")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module.build_invitation_files(source, config, site_key, sys.modules[__name__], pages)


def build(source, output, config, site_key=None):
    source, output = Path(source).resolve(), Path(output)
    if output.is_symlink() or output.resolve() == source or source in output.resolve().parents:
        raise pages.BuildError("Use a production output directory outside the repository")
    if output.exists() and (not output.is_dir() or any(output.iterdir())):
        raise pages.BuildError("Production output must be new or empty; existing files are never overwritten")
    files, ignored = invitation_files(source, config, site_key) if site_key is not None else public_files(source, config)
    output.mkdir(parents=True, exist_ok=True)
    for name, data in files.items():
        target = output / name
        target.parent.mkdir(parents=True, exist_ok=True)
        with target.open("xb") as stream:
            stream.write(data)
    verify_output(output, files)
    return files, ignored


class SafeParser(argparse.ArgumentParser):
    def error(self, _message):
        print("Invalid production arguments; values suppressed. Use --help.", file=sys.stderr)
        raise SystemExit(2)


def main(argv=None):
    parser = SafeParser(description=__doc__)
    parser.add_argument("--source", type=Path, default=Path(__file__).resolve().parents[1])
    settings = parser.add_mutually_exclusive_group()
    settings.add_argument("--config", type=Path, default=Path(__file__).resolve().parents[1] / "deploy/production.local.json")
    settings.add_argument("--github-actions", action="store_true", help="Use only the pinned production Actions key")
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--verify-only", action="store_true")
    parser.add_argument("--invite", action="store_true", help="Build the invitation candidate with a public Turnstile key")
    args = parser.parse_args(argv)
    try:
        config = load_actions_config() if args.github_actions else load_config(args.config)
        site_key = os.environ.get("MOVIE_LOG_PRODUCTION_TURNSTILE_SITE_KEY", "") if args.invite else None
        if args.verify_only:
            files, _ = invitation_files(args.source, config, site_key) if args.invite else public_files(args.source, config)
            verify_output(args.output, files)
        else:
            files, _ = build(args.source, args.output, config, site_key)
    except (pages.BuildError, OSError, UnicodeError, ImportError):
        print("Production build stopped: check confirmed public settings, source and empty output. Values suppressed.", file=sys.stderr)
        return 1
    print("Verified PRODUCTION artifact: " + str(len(files)) + " files; project " + PROJECT_REF + "; site " + SITE_URL)
    print("JavaScript syntax and artifact checks passed. No upload or database connection performed.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
