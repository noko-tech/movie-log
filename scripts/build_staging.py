"""Offline STAGING-only renderer. Never connects, uploads or reads secret stores."""
import argparse
import json
import re
import sys
from pathlib import Path

import build_pages as pages

SITE_URL = "https://movie-log-staging-noko.pages.dev/"
CONFIG_KEYS = {"environment", "site_url", "supabase_url", "supabase_publishable_key", "confirmed_project_ref"}
DISABLED_MESSAGE = "STAGINGではバックアップ復元を利用できません。"
MAX_FILES, MAX_FILE_BYTES = 1000, 25 * 1024 * 1024
LOCAL_PATTERN = re.compile(
    rb"localhost|host\.docker\.internal|127(?:\.[0-9]{1,3}){3}|0\.0\.0\.0|\[::1\]|"
    rb"192\.168\.[0-9.]+|10\.[0-9]+\.[0-9]+\.[0-9]+|172\.(?:1[6-9]|2[0-9]|3[01])\.[0-9.]+|file://", re.I)
EXTRA_SECRETS = (
    rb"\b(?:GOCSPX-[A-Za-z0-9_-]+|ya29\.[A-Za-z0-9_.-]+|AIza[A-Za-z0-9_-]{20,})",
    rb"(?:client[_-]?secret|TMDB_(?:ACCESS_TOKEN|API_KEY)|SUPABASE_(?:SERVICE_ROLE_KEY|SECRET_KEY))"
    rb"[\"']?\s*[:=]\s*[\"'][^\"']+[\"']",
)


def config_values(config):
    if (not isinstance(config, dict) or set(config) != CONFIG_KEYS
            or any(type(v) is not str for v in config.values())
            or config["environment"] != "STAGING" or config["site_url"] != SITE_URL):
        raise pages.BuildError("Use the exact STAGING configuration schema and site URL")
    match = re.fullmatch(r"https://([a-z0-9]{20})\.supabase\.co", config["supabase_url"])
    if not match or match[1] != config["confirmed_project_ref"]:
        raise pages.BuildError("STAGING project URL and manually confirmed project ref must match")
    if not re.fullmatch(r"sb_publishable_[A-Za-z0-9_-]{16,200}", config["supabase_publishable_key"]):
        raise pages.BuildError("A STAGING publishable key is required; secret and JWT keys are rejected")
    return dict(config)


def unique_object(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise pages.BuildError("Duplicate STAGING config fields are rejected")
        result[key] = value
    return result


def load_config(path):
    path = Path(path)
    if path.is_symlink() or not path.is_file() or path.stat().st_nlink != 1 or path.stat().st_size > 8192:
        raise pages.BuildError("Use a small regular STAGING config file; copy the example and fill public values")
    try:
        return config_values(json.loads(path.read_text(encoding="utf-8"), object_pairs_hook=unique_object))
    except (OSError, ValueError) as error:
        if isinstance(error, pages.BuildError):
            raise
        raise pages.BuildError("Cannot parse STAGING config; input values suppressed") from None


def replace_once(source, old, new):
    if source.count(old) != 1:
        raise pages.BuildError("Source structure changed; review STAGING transformation before building")
    return source.replace(old, new, 1)


def replace_block(source, start, end, replacement):
    if source.count(start) != 1 or source.count(end) != 1:
        raise pages.BuildError("Source block changed; review STAGING transformation before building")
    first, last = source.index(start), source.index(end)
    if last <= first:
        raise pages.BuildError("Invalid STAGING source block boundaries")
    return source[:first] + replacement + source[last:]


def assignment(source, name, value):
    pattern = r'(const ' + re.escape(name) + r' = )"[^"\n]*";'
    result, count = re.subn(pattern, lambda m: m[1] + json.dumps(value) + ";", source)
    if count != 1:
        raise pages.BuildError("Expected one reviewed connection setting in source")
    return result


def disable_control(source, element_id):
    pattern = r'(<(?:button|input)\b[^>]*\bid="' + re.escape(element_id) + r'")'
    result, count = re.subn(pattern, lambda m: m[1] + ' disabled aria-disabled="true" title="' + DISABLED_MESSAGE + '"', source)
    if count != 1:
        raise pages.BuildError("Backup restore control changed; review before building")
    return result


def render_html(source, config):
    config = config_values(config)
    for name, value in {
        "TMDB_FUNCTION_URL": config["supabase_url"] + "/functions/v1/tmdb-v2",
        "projectUrl": config["supabase_url"],
        "publishableKey": config["supabase_publishable_key"],
        "siteUrl": SITE_URL,
    }.items():
        source = assignment(source, name, value)
    source = replace_once(source, "<head>", '<head>\n    <meta name="movie-log-environment" content="STAGING">\n    <meta name="robots" content="noindex,nofollow,noarchive">')
    source = replace_block(source, "        function emailRedirectUrl() {", "        function googleAttempt(", '''        function stagingLocationAllowed() {
          const configured = new URL(siteUrl);
          return location.origin === configured.origin &&
            [configured.pathname, `${configured.pathname}index.html`].includes(location.pathname);
        }

        function emailRedirectUrl() {
          return stagingLocationAllowed() ? siteUrl : null;
        }

        function googleRedirectUrl() {
          return stagingLocationAllowed() ? siteUrl : null;
        }

''')
    source = replace_once(source, "            client = window.supabase.createClient(projectUrl, publishableKey, {",
                          '            if (!stagingLocationAllowed()) throw new Error("Unsupported STAGING origin");\n'
                          "            client = window.supabase.createClient(projectUrl, publishableKey, {")
    source = disable_control(source, "backupRestoreBtn")
    source = disable_control(source, "backupFileInput")
    line = '            const fileInput = document.getElementById("backupFileInput");'
    source = replace_once(source, line, '            if (document.getElementById("backupRestoreBtn").disabled) return;\n' + line)
    source = replace_block(source, "      async function restoreBackup(event) {", "      // ===================== 削除", '''      async function restoreBackup(event) {
        if (event?.target) event.target.value = "";
        alert("''' + DISABLED_MESSAGE + '''");
        return false;
      }

''')
    source = replace_block(source, "        // BEGIN JSON backup Supabase restore", "        // END JSON backup Supabase restore", '''        // STAGING: the unimplemented replacement RPC is excluded from this artifact.
        restoreBackupInSupabase = async function () {
          return { notify: true, message: "''' + DISABLED_MESSAGE + '''" };
        };
''')
    return source


def headers(config):
    url = config["supabase_url"]
    websocket = url.replace("https://", "wss://", 1)
    return ("/*\n"
            "  Cache-Control: no-store\n"
            "  X-Robots-Tag: noindex, nofollow, noarchive\n"
            "  X-Content-Type-Options: nosniff\n"
            "  Referrer-Policy: strict-origin-when-cross-origin\n"
            "  Content-Security-Policy: connect-src " + url + " " + websocket + "; object-src 'none'; base-uri 'self'; frame-ancestors 'none'\n").encode()


def validate_files(files, config):
    config = config_values(config)
    if len(files) > MAX_FILES or any(len(data) > MAX_FILE_BYTES for data in files.values()):
        raise pages.BuildError("STAGING artifact exceeds Cloudflare drag-and-drop file limits")
    expected_host = config["supabase_url"].split("://", 1)[1]
    for data in files.values():
        if LOCAL_PATTERN.search(data):
            raise pages.BuildError("STAGING artifact contains a local/private address")
        if b"noko-tech.github.io" in data.lower():
            raise pages.BuildError("STAGING artifact contains the production site address")
        if b"restore_movie_logs_from_backup" in data:
            raise pages.BuildError("Unimplemented backup restore RPC must not be in STAGING")
        for pattern in [*pages.SECRET_PATTERNS.values(), *EXTRA_SECRETS]:
            if re.search(pattern, data, re.I):
                raise pages.BuildError("STAGING artifact rejected: possible secret; values suppressed")
        for host in re.findall(rb"(?:https?|wss?)://([a-z0-9.-]+\.supabase\.(?:co|in))", data, re.I):
            if host.decode().lower() != expected_host:
                raise pages.BuildError("STAGING artifact contains a different Supabase project")
    html = files["index.html"].decode("utf-8")
    for name, value in {
        "projectUrl": config["supabase_url"], "publishableKey": config["supabase_publishable_key"],
        "siteUrl": SITE_URL, "TMDB_FUNCTION_URL": config["supabase_url"] + "/functions/v1/tmdb-v2",
    }.items():
        pattern = r'const ' + re.escape(name) + r' = ("[^"\n]*");'
        matches = re.findall(pattern, html)
        if len(matches) != 1 or json.loads(matches[0]) != value:
            raise pages.BuildError("STAGING Auth, TMDb and redirect settings do not match config")
    if files.get("_headers") != headers(config):
        raise pages.BuildError("STAGING response headers do not match config")


def public_files(source, config):
    config = config_values(config)
    files, ignored = pages.public_files(source)
    source_keys = re.findall(r'const publishableKey = "([^"\n]*)";', files["index.html"].decode("utf-8"))
    if config["supabase_publishable_key"] in source_keys:
        raise pages.BuildError("STAGING key must differ from the LOCAL source key")
    files["index.html"] = render_html(files["index.html"].decode("utf-8"), config).encode("utf-8")
    files["_headers"] = headers(config)
    validate_files(files, config)
    return files, ignored


def build(source, output, config):
    source, output = Path(source).resolve(), Path(output)
    if output.is_symlink() or output.resolve() == source or source in output.resolve().parents:
        raise pages.BuildError("Use a STAGING output directory outside the repository")
    if output.exists() and (not output.is_dir() or any(output.iterdir())):
        raise pages.BuildError("STAGING output must be new or empty; existing files are never removed")
    files, ignored = public_files(source, config)
    output.mkdir(parents=True, exist_ok=True)
    for name, data in files.items():
        target = output / name
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(data)
    pages.verify_output(output, files)
    return files, ignored


class SafeParser(argparse.ArgumentParser):
    def error(self, _message):
        print("Invalid STAGING arguments; input values suppressed. Use --help.", file=sys.stderr)
        raise SystemExit(2)


def main(argv=None):
    parser = SafeParser(description=__doc__)
    parser.add_argument("--source", type=Path, default=Path(__file__).resolve().parents[1])
    parser.add_argument("--config", type=Path, default=Path(__file__).resolve().parents[1] / "deploy/staging.local.json")
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--verify-only", action="store_true")
    args = parser.parse_args(argv)
    try:
        config = load_config(args.config)
        if args.verify_only:
            files, _ = public_files(args.source, config)
            pages.verify_output(args.output, files)
        else:
            files, _ = build(args.source, args.output, config)
    except (pages.BuildError, OSError, UnicodeError):
        print("STAGING build stopped: check config, source boundaries and output. No input values shown.", file=sys.stderr)
        return 1
    print("Verified STAGING artifact: " + str(len(files)) + " files; site " + SITE_URL)
    print("No upload, Supabase connection or configuration change performed.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
