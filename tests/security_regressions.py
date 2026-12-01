"""Credential lifecycle and attribution checks against disposable databases."""
import base64
import hashlib
import hmac
import json
import secrets
import struct
import subprocess
import sys
import time
import unittest

import api_integration as fixture
from integration import PHP, ROOT, TEST_ARGS, sql


def otp(secret, at=None):
    counter = int(time.time() if at is None else at) // 30
    digest = hmac.digest(base64.b32decode(secret), struct.pack('>Q', counter), 'sha1')
    offset = digest[-1] & 15
    number = struct.unpack('>I', digest[offset:offset + 4])[0] & 0x7fffffff
    return str(number % 1000000).zfill(6)


class SecurityRegressions(unittest.TestCase):
    setUpClass = classmethod(fixture.PpmApiIntegration.setUpClass.__func__)
    stop_server = classmethod(fixture.PpmApiIntegration.stop_server.__func__)
    api = fixture.PpmApiIntegration.api
    login = fixture.PpmApiIntegration.login

    def setUp(self):
        self.login('admin')
        self.username = 'mfa-' + secrets.token_hex(6)
        self.user = self.api('POST', '/users', {'username': self.username, 'displayName': 'Security test',
            'email': self.username + '@example.test', 'role': 'ADMIN', 'password': self.password})['id']
        self.login(self.username)

    def enroll(self):
        start = self.api('POST', '/auth/mfa/enroll', {'currentPassword': self.password}, user=self.username)
        self.assertFalse(self.api('GET', '/auth/mfa', user=self.username)['enabled'])
        start['confirmationCode'] = otp(start['secret'])
        result = self.api('POST', '/auth/mfa/confirm', {'currentPassword': self.password, 'otp': start['confirmationCode']}, user=self.username)
        self.assertTrue(result['enabled'])
        self.assertEqual(len(result['recoveryCodes']), 10)
        return start, result['recoveryCodes']

    def login_code(self, code=None, expected=200):
        body = {'username': self.username, 'password': self.password}
        if code is not None:
            body['otp'] = code
        return self.api('POST', '/auth/login', body, user=None, expected=expected)

    def test_01_vectors_and_two_phase_enrollment(self):
        vectors = subprocess.run(PHP + ['tests/mfa_vectors.php'], cwd=ROOT, capture_output=True, text=True)
        self.assertEqual(vectors.returncode, 0, vectors.stderr)
        start, codes = self.enroll()
        self.assertTrue(start['otpauthUri'].startswith('otpauth://totp/PPMS%3A'))
        self.assertEqual(self.login_code(expected=401)['error'], 'INVALID_CREDENTIALS')
        # The enrollment code cannot immediately be reused for sign-in.
        self.login_code(start['confirmationCode'], expected=401)
        self.login_code(codes[0])
        self.login_code(codes[0], expected=401)
        self.assertEqual(self.api('GET', '/auth/mfa', user=self.username)['recoveryCodesRemaining'], 9)
        stored = sql("SELECT CONCAT(secretCipher,':',recoveryHashesJson) FROM AuthSecondFactor WHERE userId='" + self.user + "'")
        self.assertNotIn(start['secret'], stored)
        self.assertNotIn(codes[1], stored)
        audit = sql("SELECT GROUP_CONCAT(COALESCE(afterJson,'')) FROM AuditLog WHERE entityId='" + self.user + "'")
        self.assertNotIn(start['secret'], audit)
        self.assertNotIn(codes[1], audit)

    def test_02_password_and_factor_required_to_disable_and_rotate(self):
        _, codes = self.enroll()
        other = self.login_code(codes[0])
        self.tokens['other-session'] = other['token']
        self.api('POST', '/auth/mfa/disable', {'currentPassword': 'wrong', 'otp': codes[1]}, user=self.username, expected=403)
        rotated = self.api('POST', '/auth/mfa/recovery-codes', {'currentPassword': self.password, 'otp': codes[1]}, user=self.username)
        self.api('GET', '/me', user='other-session', expected=401)
        self.login_code(codes[2], expected=401)
        self.login_code(rotated['recoveryCodes'][0])
        self.api('POST', '/auth/mfa/disable', {'currentPassword': self.password, 'otp': rotated['recoveryCodes'][1]}, user=self.username)
        self.assertFalse(self.api('GET', '/auth/mfa', user=self.username)['enabled'])
        self.login_code()

    def test_03_failed_management_attempts_persist_and_expired_enrollment_refused(self):
        start = self.api('POST', '/auth/mfa/enroll', {'currentPassword': self.password}, user=self.username)
        for _ in range(5):
            self.api('POST', '/auth/mfa/confirm', {'currentPassword': self.password, 'otp': 'invalid'}, user=self.username, expected=403)
        self.api('POST', '/auth/mfa/confirm', {'currentPassword': self.password, 'otp': otp(start['secret'])}, user=self.username, expected=429)
        self.assertEqual(sql("SELECT failureCount FROM AuthSecondFactor WHERE userId='" + self.user + "'"), '5')
        sql("UPDATE AuthSecondFactor SET lockedUntil=DATE_SUB(UTC_TIMESTAMP(),INTERVAL 1 SECOND),pendingExpiresAt=DATE_SUB(UTC_TIMESTAMP(),INTERVAL 1 SECOND) WHERE userId='" + self.user + "'")
        self.api('POST', '/auth/mfa/confirm', {'currentPassword': self.password, 'otp': otp(start['secret'])}, user=self.username, expected=409)
        self.login_code()  # Unconfirmed enrollment never locks out password login.

    def test_04_reset_password_does_not_remove_factor_and_local_recovery_revokes_sessions(self):
        _, codes = self.enroll()
        self.api('POST', '/users/' + self.user + '/reset-password', {'newPassword': self.password})
        self.login_code(expected=401)
        token = self.login_code(codes[0])['token']
        self.tokens[self.username] = token
        result = subprocess.run(PHP + ['index.php', 'accounts', 'reset_mfa'], cwd=ROOT, env=self.env,
            input=json.dumps({'userId': self.user, 'reason': 'Verified local recovery exercise'}), capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.api('GET', '/me', user=self.username, expected=401)
        self.login_code()
        self.assertEqual(sql("SELECT COUNT(*) FROM AuditLog WHERE JSON_UNQUOTE(JSON_EXTRACT(afterJson,'$.event'))='MFA_OPERATOR_RESET' AND entityId='" + self.user + "'"), '1')

    def test_05_session_heartbeat_is_bounded_and_never_revives_revoked_session(self):
        token_hash = hashlib.sha256(self.tokens[self.username].encode()).hexdigest()
        sql("UPDATE AuthSession SET lastSeenAt=DATE_SUB(UTC_TIMESTAMP(),INTERVAL 2 MINUTE),idleExpiresAt=DATE_ADD(UTC_TIMESTAMP(),INTERVAL 20 MINUTE) WHERE refreshTokenHash='" + token_hash + "'")
        self.api('GET', '/me', user=self.username)
        first = sql("SELECT lastSeenAt FROM AuthSession WHERE refreshTokenHash='" + token_hash + "'")
        for _ in range(4):
            self.api('GET', '/me', user=self.username)
        self.assertEqual(first, sql("SELECT lastSeenAt FROM AuthSession WHERE refreshTokenHash='" + token_hash + "'"))

        sql("UPDATE AuthSession SET revokedAt=UTC_TIMESTAMP() WHERE refreshTokenHash='" + token_hash + "'")
        self.api('GET', '/me', user=self.username, expected=401)
        self.assertEqual(first, sql("SELECT lastSeenAt FROM AuthSession WHERE refreshTokenHash='" + token_hash + "'"))

    def test_06_public_root_deployment_probe(self):
        probe = subprocess.run([sys.executable, 'scripts/deployment_check.py', '--base-url', self.base.removesuffix('/api/v1'), '--allow-http'],
            cwd=ROOT, capture_output=True, text=True)
        self.assertEqual(probe.returncode, 0, probe.stdout + probe.stderr)
        self.assertTrue(json.loads(probe.stdout)['passed'])


if __name__ == '__main__':
    unittest.main(argv=[__file__] + TEST_ARGS, verbosity=2)
