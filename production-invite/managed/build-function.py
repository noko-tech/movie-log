"""Build an isolated production Function review directory. No network or upload."""
import argparse
import os
from pathlib import Path

HERE = Path(__file__).resolve().parent


def build(output):
    http = (HERE.parent / 'staging-managed/http.mjs').read_text(encoding='utf-8')
    staging_origin = "const ORIGIN = 'https://movie-log-staging-noko.pages.dev';"
    if http.count(staging_origin) != 1:
        raise ValueError('Reviewed HTTP origin boundary changed')
    http = http.replace(staging_origin, "const ORIGIN = 'https://noko-tech.github.io';").split('\n', 1)[1]
    bundle = {
        'index.ts': (HERE / 'index.ts').read_bytes(),
        'runtime.mjs': (HERE / 'runtime.mjs').read_bytes(),
        'handler.mjs': (HERE.parent / 'server-managed/handler.mjs').read_bytes(),
        'http.mjs': http.encode(),
    }
    if any(marker in data for data in bundle.values() for marker in
           (b'ghyzmaggkjppxjahkuvj', b'.pages.dev', b'registration_ticket', b'sb_secret_')):
        raise ValueError('Unexpected environment or credential material in Function bundle')
    output.mkdir(mode=0o700, exist_ok=False)
    for name, data in bundle.items():
        with os.fdopen(os.open(output/name, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), 'wb') as stream:
            stream.write(data)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--output', type=Path, required=True)
    build(parser.parse_args().output)
