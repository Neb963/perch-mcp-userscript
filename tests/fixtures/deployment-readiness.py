import io
import json
import unittest
from unittest.mock import patch
from urllib.error import HTTPError, URLError

import verify_deployed_gateway as verifier

COMMIT = 'a' * 40
DEPLOYMENT = '11111111-1111-4111-8111-111111111111'
OTHER_DEPLOYMENT = '22222222-2222-4222-8222-222222222222'
VERSION = '0.3.0'
ORIGIN = 'https://fixture.invalid'


class Response(io.BytesIO):
    code = 200

    def read(self, size):
        if size != verifier.MAX_RESPONSE_BYTES + 1:
            raise AssertionError('The verifier must read one bounded window.')
        return super().read(size)


def check(id, status='completed', conclusion='success', version=DEPLOYMENT):
    return {'id': id, 'status': status, 'conclusion': conclusion, 'head_sha': COMMIT,
            'name': 'Workers Builds: perch-mcp-userscript', 'details_url': ORIGIN + '/production/builds/fixture',
            'app': {'slug': 'cloudflare-workers-and-pages'}, 'output': {'summary': f'Version ID: {version}'}}


class ReadinessTest(unittest.TestCase):
    def setUp(self):
        common = {'ok': True, 'version': VERSION, 'sourceCommit': COMMIT, 'deploymentVersionId': DEPLOYMENT,
                  'automaticRetirementSupported': True}
        self.live = dict(common, role='worker-liveness')
        self.health = dict(common, schemaVersion=1, paired=True, configured=True)

    def verdict(self, deployment=DEPLOYMENT):
        return verifier.readiness(verifier.Probe(200, 'OK', self.live), verifier.Probe(200, 'OK', self.health),
                                  VERSION, COMMIT, deployment)

    def test_requires_exact_production_identity_and_both_health_flags(self):
        self.assertEqual(self.verdict(), 'READY')
        self.health['ok'] = False
        self.assertEqual(self.verdict(), 'NOT_READY')
        self.health['ok'] = True
        self.live['ok'] = False
        self.assertEqual(self.verdict(), 'NOT_READY')
        self.live['ok'] = True
        self.health['schemaVersion'] = True
        self.assertEqual(self.verdict(), 'INVALID_SCHEMA')
        self.health['schemaVersion'] = 1
        self.health['paired'] = False
        self.assertEqual(self.verdict(), 'NOT_READY')

    def test_nullable_commit_requires_independent_matching_version(self):
        self.health['sourceCommit'] = None
        self.live['sourceCommit'] = None
        self.assertEqual(self.verdict(), 'READY')
        self.assertEqual(self.verdict(OTHER_DEPLOYMENT), 'DEPLOYMENT_MISMATCH')
        self.assertEqual(self.verdict(None), 'DEPLOYMENT_MISMATCH')
        self.health['sourceCommit'] = 'b' * 40
        self.assertEqual(self.verdict(), 'DEPLOYMENT_MISMATCH')
        self.health.pop('sourceCommit')
        self.assertEqual(self.verdict(), 'DEPLOYMENT_MISMATCH')

    def test_bounded_probe_classifies_safe_failures(self):
        exact = b'{}' + b' ' * (verifier.MAX_RESPONSE_BYTES - 2)
        for raw, outcome in ((exact, 'OK'), (exact + b' ', 'RESPONSE_TOO_LARGE'),
                             (b'{', 'INVALID_JSON'), (b'{"integer":' + b'1' * 8000 + b'}', 'INVALID_JSON'),
                             (b'[]', 'INVALID_SCHEMA')):
            with self.subTest(outcome=outcome):
                result = verifier.probe(ORIGIN, '/health', lambda *_args, **_kwargs: Response(raw))
                self.assertEqual(result.outcome, outcome)
        for error, outcome in ((TimeoutError('synthetic private data'), 'TIMEOUT'),
                               (URLError(TimeoutError('synthetic private data')), 'TIMEOUT'),
                               (URLError('synthetic private data'), 'TRANSPORT'),
                               (HTTPError(ORIGIN, 503, 'synthetic private data', {}, io.BytesIO(b'{}')), 'HTTP_STATUS')):
            with self.subTest(outcome=outcome):
                def fail(*_args, **_kwargs):
                    raise error
                result = verifier.probe(ORIGIN, '/health', fail)
                self.assertEqual(result.outcome, outcome)
                self.assertNotIn('private data', json.dumps(verifier.evidence(result)))

    def test_terminal_build_failure_takes_precedence_over_the_previous_success(self):
        older = check(10)
        self.assertEqual(verifier.classify_build([older], COMMIT), ('VERIFIED', DEPLOYMENT))
        wrong = dict(check(20), head_sha='b' * 40)
        self.assertEqual(verifier.classify_build([older, wrong], COMMIT), ('VERIFIED', DEPLOYMENT))
        self.assertEqual(verifier.classify_build([older, check(20, 'in_progress')], COMMIT), ('PENDING', None))
        for conclusion in ('failure', 'cancelled'):
            result = verifier.classify_build([older, check(20, conclusion=conclusion)], COMMIT)
            self.assertEqual(result, ('COMPLETED_WITHOUT_SUCCESS', None))
            with patch.object(verifier.subprocess, 'check_output', return_value=COMMIT), \
                    patch.dict(verifier.os.environ, {'GITHUB_REPOSITORY': 'fixture/repo'}), \
                    patch.object(verifier, 'deployment_check', return_value=result), \
                    patch.object(verifier, 'probe') as probe, patch.object(verifier.time, 'sleep') as sleep:
                with self.assertRaisesRegex(SystemExit, 'completed without success'):
                    verifier.main()
                probe.assert_not_called()
                sleep.assert_not_called()


if __name__ == '__main__':
    unittest.main()
