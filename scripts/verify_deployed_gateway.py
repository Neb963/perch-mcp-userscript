import json
import os
import re
import subprocess
import time
from dataclasses import dataclass
from http.client import HTTPException
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen

ORIGIN = 'https://perch-mcp-userscript.peterconemannn.workers.dev'
MAX_RESPONSE_BYTES = 8192
CHECK_WINDOW_SECONDS = 10
CHECK_ATTEMPTS = 30
SHA = re.compile(r'[0-9a-f]{40}')
VERSION = re.compile(r'[0-9]+\.[0-9]+\.[0-9]+')
UUID = re.compile(r'[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}')
REGISTRY_STAGES = {'DO_STUB', 'SQL_INIT', 'CORE_READ', 'CORE_VALIDATE', 'REGISTRY_RESPONSE'}
REGISTRY_REASONS = {
    'REGISTRY_QUOTA', 'REGISTRY_OVERLOADED', 'REGISTRY_STORAGE_FULL',
    'REGISTRY_STORAGE_CORRUPT', 'REGISTRY_STORAGE_UNAVAILABLE', 'REGISTRY_SCHEMA_INCOMPATIBLE',
    'REGISTRY_CONFIGURATION_INVALID', 'REGISTRY_TIMEOUT', 'REGISTRY_HTTP_ERROR',
    'REGISTRY_UNCLASSIFIED', 'REGISTRY_RUNTIME_LIMIT', 'REGISTRY_LIMIT_UNSPECIFIED',
}
QUOTA_DIMENSIONS = {'DURATION', 'ROWS_READ', 'ROWS_WRITTEN', 'REQUESTS', 'SPENDING', 'STORAGE', 'UNKNOWN'}


@dataclass(frozen=True)
class Probe:
    status: int | None
    outcome: str
    data: dict


def probe(origin, path, open_request=urlopen):
    request = Request(origin + path, headers={
        'Accept': 'application/json', 'Cache-Control': 'no-cache', 'User-Agent': 'perch-mcp-deployment-smoke/1',
    })
    status = None
    try:
        try:
            response = open_request(request, timeout=8)
        except HTTPError as error:
            response = error
        with response:
            status = response.code
            raw = response.read(MAX_RESPONSE_BYTES + 1)
    except TimeoutError:
        return Probe(status, 'TIMEOUT', {})
    except URLError as error:
        return Probe(status, 'TIMEOUT' if isinstance(error.reason, TimeoutError) else 'TRANSPORT', {})
    except (OSError, HTTPException):
        return Probe(status, 'TRANSPORT', {})
    if len(raw) > MAX_RESPONSE_BYTES:
        return Probe(status, 'RESPONSE_TOO_LARGE', {})
    try:
        data = json.loads(raw.decode('utf-8'))
    except (ValueError, RecursionError):
        return Probe(status, 'HTTP_STATUS' if status != 200 else 'INVALID_JSON', {})
    if not isinstance(data, dict):
        return Probe(status, 'HTTP_STATUS' if status != 200 else 'INVALID_SCHEMA', {})
    return Probe(status, 'OK' if status == 200 else 'HTTP_STATUS', data)


def classify_build(checks, commit):
    matching = [check for check in checks if isinstance(check, dict)
                and isinstance(check.get('id'), int) and check.get('head_sha') == commit
                and isinstance(check.get('app'), dict) and check['app'].get('slug') == 'cloudflare-workers-and-pages'
                and check.get('name') == 'Workers Builds: perch-mcp-userscript'
                and isinstance(check.get('details_url'), str) and '/production/builds/' in check['details_url']]
    if not matching:
        return 'UNAVAILABLE', None
    newest = max(matching, key=lambda check: check['id'])
    if newest.get('status') != 'completed':
        return 'PENDING', None
    if newest.get('conclusion') != 'success':
        return 'COMPLETED_WITHOUT_SUCCESS', None
    output = newest.get('output')
    summary = output.get('summary') if isinstance(output, dict) else None
    versions = re.findall(r'Version ID:\s*(' + UUID.pattern + r')\b', summary) if isinstance(summary, str) else []
    return ('VERIFIED', versions[0].lower()) if len(versions) == 1 else ('UNVERIFIED_VERSION', None)


def deployment_check(repository, commit):
    try:
        result = subprocess.run(
            ['gh', 'api', f'repos/{repository}/commits/{commit}/check-runs?per_page=100'],
            capture_output=True, text=True, timeout=8, check=True,
        )
        data = json.loads(result.stdout)
        if isinstance(data, dict) and isinstance(data.get('check_runs'), list):
            return classify_build(data['check_runs'], commit)
    except (subprocess.SubprocessError, ValueError, OSError):
        pass
    return 'UNAVAILABLE', None


def matches_deployment(data, commit, version_id):
    reported = data.get('deploymentVersionId')
    return bool(isinstance(version_id, str) and UUID.fullmatch(version_id)
                and isinstance(reported, str) and reported.lower() == version_id.lower()
                and 'sourceCommit' in data and data['sourceCommit'] in (None, commit))


def readiness(liveness, health, version, commit, version_id):
    live, state = liveness.data, health.data
    if liveness.outcome != 'OK' or health.outcome != 'OK':
        return 'PROBE_FAILED'
    if (live.get('role') != 'worker-liveness' or type(live.get('ok')) is not bool
            or type(state.get('ok')) is not bool or type(state.get('schemaVersion')) is not int
            or state['schemaVersion'] != 1 or type(state.get('configured')) is not bool
            or type(state.get('paired')) is not bool):
        return 'INVALID_SCHEMA'
    if live.get('version') != version or state.get('version') != version:
        return 'VERSION_MISMATCH'
    if not (matches_deployment(live, commit, version_id) and matches_deployment(state, commit, version_id)):
        return 'DEPLOYMENT_MISMATCH'
    if (live['ok'] is not True or state['ok'] is not True or not state['configured'] or not state['paired']
            or live.get('automaticRetirementSupported') is not True
            or state.get('automaticRetirementSupported') is not True):
        return 'NOT_READY'
    return 'READY'


def evidence(result):
    data = result.data

    def matching(key, pattern):
        value = data.get(key)
        return value if isinstance(value, str) and pattern.fullmatch(value) else None

    def allowlisted(key, choices):
        value = data.get(key)
        return value if isinstance(value, str) and value in choices else None

    return {'status': result.status, 'outcome': result.outcome, 'version': matching('version', VERSION),
            'deploymentVersionId': matching('deploymentVersionId', UUID), 'sourceCommit': matching('sourceCommit', SHA),
            'traceId': matching('traceId', UUID), 'reason': allowlisted('reason', REGISTRY_REASONS),
            'quotaDimension': allowlisted('quotaDimension', QUOTA_DIMENSIONS),
            'stage': allowlisted('stage', REGISTRY_STAGES),
            'paired': data.get('paired') is True, 'configured': data.get('configured') is True,
            'automaticRetirementSupported': data.get('automaticRetirementSupported') is True}


def main():
    # The production workflow verifies identity via Cloudflare Git integration.
    # It never deploys, pairs, sends credentials or alters Registry state.
    text = Path('apps/gateway/src/common.ts').read_text()
    expected = re.search(r'export const VERSION = "([0-9.]+)"', text)
    commit = subprocess.check_output(['git', 'rev-parse', 'HEAD'], text=True).strip()
    if not expected or not SHA.fullmatch(commit) or not VERSION.fullmatch(expected[1]):
        raise SystemExit('Invalid checkout identity.')
    version = expected[1]
    print('Expected Worker version and commit:', version, commit, flush=True)
    for attempt in range(1, CHECK_ATTEMPTS + 1):
        status, deployment = deployment_check(os.environ['GITHUB_REPOSITORY'], commit)
        if status == 'COMPLETED_WITHOUT_SUCCESS':
            raise SystemExit('The exact Cloudflare production build completed without success.')
        if deployment is None:
            print(json.dumps({'attempt': attempt, 'cloudflareBuild': status}), flush=True)
        else:
            live, health = probe(ORIGIN, '/live'), probe(ORIGIN, '/health')
            verdict = readiness(live, health, version, commit, deployment)
            print(json.dumps({'attempt': attempt, 'expectedDeploymentVersionId': deployment,
                              'readiness': verdict, 'live': evidence(live), 'health': evidence(health)}), flush=True)
            if verdict == 'READY':
                metadata = probe(ORIGIN, '/.well-known/oauth-authorization-server')
                issuer_matches = metadata.data.get('issuer') == ORIGIN
                print(json.dumps({'oauthMetadataOutcome': metadata.outcome, 'issuerMatches': issuer_matches}), flush=True)
                if metadata.outcome == 'OK' and issuer_matches:
                    print('Production readiness, OAuth metadata and exact Cloudflare deployment verified.', flush=True)
                    return
            if (health.status == 503 and evidence(health)['stage'] is not None
                    and live.data.get('version') == health.data.get('version') == version
                    and matches_deployment(live.data, commit, deployment)
                    and matches_deployment(health.data, commit, deployment)):
                raise SystemExit('Deployed version is blocked by a classified Registry fault.')
        if attempt != CHECK_ATTEMPTS:
            time.sleep(CHECK_WINDOW_SECONDS)
    raise SystemExit('Production readiness was not verified within the bounded deployment window.')


if __name__ == '__main__':
    main()
