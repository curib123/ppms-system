#!/usr/bin/env python3
"""Read-only deployment probes. Never submits credentials, writes or response bodies."""
import argparse
import json
import sys
from urllib.error import HTTPError, URLError
from urllib.parse import urljoin, urlparse
from urllib.request import Request, build_opener, HTTPRedirectHandler


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def probe(base, path, ready=False):
    url = urljoin(base, path)
    try:
        response = build_opener(NoRedirect).open(Request(url, headers={'User-Agent': 'PPMS deployment check'}), timeout=15)
    except HTTPError as error:
        response = error
    except (OSError, URLError):
        return {'path': path, 'passed': False, 'error': 'CONNECTION_FAILED'}
    with response:
        status = response.status
        if ready:
            try:
                body = json.loads(response.read(16385))
                checks = body.get('checks')
                expected = {'database', 'schema', 'signing', 'timezone'}
                passed = (status == 200 and body.get('status') == 'ready' and isinstance(checks, dict)
                    and expected.issubset(checks) and all(value is True for value in checks.values()))
            except (ValueError, AttributeError):
                passed = False
        else:
            # Do not download or display the potentially sensitive file.
            passed = status in (401, 403, 404, 410)
        return {'path': path, 'status': status, 'passed': passed}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--base-url', required=True, help='Canonical externally reachable application URL')
    parser.add_argument('--allow-http', action='store_true', help='Only for a disposable local test, never production')
    args = parser.parse_args()
    parsed = urlparse(args.base_url)
    if parsed.scheme not in ('http', 'https') or not parsed.netloc or parsed.username or parsed.password or parsed.query or parsed.fragment:
        parser.error('Use an HTTP(S) base URL without credentials, query or fragment.')
    local = parsed.hostname in ('localhost', '127.0.0.1', '::1')
    if parsed.scheme != 'https' and not (args.allow_http and local):
        parser.error('HTTPS is required. --allow-http is restricted to loopback test instances.')
    base = args.base_url.rstrip('/') + '/'
    checks = [probe(base, 'ready', ready=True)]
    for path in ('.git/config', '.env', 'application/config/local.php', 'database/default_data.sql', 'docs/SA%20Documents.zip', 'tests/api_fixture.php'):
        checks.append(probe(base, path))
    print(json.dumps({'passed': all(check['passed'] for check in checks), 'checks': checks,
        'scope': 'Readiness and common document-root leaks; physical devices, proxy policy and production load require separate evidence.'}, indent=2))
    return 0 if all(check['passed'] for check in checks) else 1


if __name__ == '__main__':
    raise SystemExit(main())
