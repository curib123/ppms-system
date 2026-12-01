<?php
defined('BASEPATH') OR exit('No direct script access allowed');
require_once __DIR__.'/Ppms_values.php';

/** Optional RFC 6238 TOTP; enrollment never changes an account until confirmed. */
class Ppms_mfa_service
{
    private $store;
    public function __construct()
    {
        $ci =& get_instance();
        $ci->load->model('Ppms_store_model', 'ppms_store');
        $this->store = $ci->ppms_store;
    }

    public function status($actor)
    {
        $row = $this->store->row('SELECT enabledAt,pendingExpiresAt,recoveryHashesJson FROM AuthSecondFactor WHERE userId=?', array($actor['id']));
        return array('enabled' => !empty($row['enabledAt']),
            'pending' => !empty($row['pendingExpiresAt']) && $row['pendingExpiresAt'] > Ppms_values::now(),
            'recoveryCodesRemaining' => count((array) ($row['recoveryHashesJson'] ?? array())));
    }

    /** Called only while login holds the User row and its rate-limit locks. */
    public function loginAllowed($user, $code)
    {
        $row = $this->store->row('SELECT * FROM AuthSecondFactor WHERE userId=? FOR UPDATE', array($user['id']));
        return !$row || !$row['enabledAt'] || $this->consume($row, $code);
    }

    public function manage($actor, $action, $input)
    {
        $result = $this->store->transaction(function () use ($actor, $action, $input) {
            // Same lock order as login, password reset and account revocation.
            $user = $this->store->row('SELECT * FROM User WHERE id=? FOR UPDATE', array($actor['id']));
            if (!$user || $user['accountStatus'] !== 'ACTIVE') { throw new Ppms_problem('USER_ACCESS_REVOKED', 403); }
            $this->store->execute('INSERT IGNORE INTO AuthSecondFactor(userId) VALUES (?)', array($user['id']));
            $row = $this->store->row('SELECT * FROM AuthSecondFactor WHERE userId=? FOR UPDATE', array($user['id']));
            if ($row['lockedUntil'] && $row['lockedUntil'] > Ppms_values::now()) {
                return new Ppms_problem('MFA_VERIFICATION_LOCKED', 429, array('retryAfterSeconds' => 900));
            }
            $password = $input['currentPassword'] ?? NULL;
            if (!is_string($password) || strlen($password) > 72 || !password_verify($password, $user['passwordHash'])) {
                return $this->failure($row, $actor);
            }
            if ($action === 'enroll') {
                if ($row['enabledAt']) { throw new Ppms_problem('MFA_ALREADY_ENABLED', 409); }
                $secret = random_bytes(20);
                $expires = gmdate('Y-m-d H:i:s', time() + 600);
                $this->store->execute('UPDATE AuthSecondFactor SET pendingCipher=?,pendingExpiresAt=?,updatedAt=UTC_TIMESTAMP(3) WHERE userId=?',
                    array($this->encrypt($secret, $user['id']), $expires, $user['id']));
                $this->store->audit($actor, 'CONFIG_CHANGE', 'AuthSecondFactor', $user['id'], array('event' => 'MFA_ENROLLMENT_STARTED'));
                $base32 = self::base32($secret);
                return array('secret' => $base32, 'expiresAt' => str_replace(' ', 'T', $expires).'Z',
                    'otpauthUri' => 'otpauth://totp/'.rawurlencode('PPMS:'.$user['username']).'?secret='.$base32.'&issuer=PPMS&algorithm=SHA1&digits=6&period=30');
            }
            if ($action === 'confirm') {
                if ($row['enabledAt']) { throw new Ppms_problem('MFA_ALREADY_ENABLED', 409); }
                if (!$row['pendingCipher'] || $row['pendingExpiresAt'] <= Ppms_values::now()) { throw new Ppms_problem('MFA_ENROLLMENT_EXPIRED', 409); }
                $step = $this->matchStep($this->decrypt($row['pendingCipher'], $user['id']), $input['otp'] ?? NULL, -1);
                if ($step === NULL) { return $this->failure($row, $actor); }
                $this->store->execute('UPDATE AuthSecondFactor SET secretCipher=pendingCipher,pendingCipher=NULL,pendingExpiresAt=NULL,
                    enabledAt=UTC_TIMESTAMP(3),lastUsedStep=?,failureCount=0,lockedUntil=NULL,updatedAt=UTC_TIMESTAMP(3) WHERE userId=?', array($step, $user['id']));
            } else {
                if (!in_array($action, array('disable','recovery-codes'), TRUE)) { throw new Ppms_problem('ENDPOINT_NOT_FOUND', 404); }
                if (!$row['enabledAt']) { throw new Ppms_problem('MFA_NOT_ENABLED', 409); }
                if (!$this->consume($row, $input['otp'] ?? NULL)) { return $this->failure($row, $actor); }
            }
            $codes = array();
            if ($action === 'disable') {
                $this->store->execute('DELETE FROM AuthSecondFactor WHERE userId=?', array($user['id']));
            } else {
                $codes = $this->recoveryCodes($user['id']);
                $this->store->execute('UPDATE AuthSecondFactor SET failureCount=0,lockedUntil=NULL WHERE userId=?', array($user['id']));
            }
            $this->revokeOtherSessions($actor);
            $this->store->audit($actor, 'CONFIG_CHANGE', 'AuthSecondFactor', $user['id'],
                array('event' => $action === 'disable' ? 'MFA_DISABLED' : ($action === 'confirm' ? 'MFA_ENABLED' : 'MFA_RECOVERY_ROTATED')));
            $response = array('enabled' => $action !== 'disable', 'sessionsRevoked' => TRUE);
            if ($codes) { $response['recoveryCodes'] = $codes; }
            return $response;
        });
        // Throw only after committing failed-attempt counters.
        if ($result instanceof Ppms_problem) { throw $result; }
        return $result;
    }

    public function resetFromCli($userId, $reason)
    {
        if (PHP_SAPI !== 'cli') { throw new Ppms_problem('CLI_ONLY', 403); }
        return $this->store->transaction(function () use ($userId, $reason) {
            if (!$this->store->row('SELECT id FROM User WHERE id=? FOR UPDATE', array($userId))) { throw new Ppms_problem('USER_NOT_FOUND', 404); }
            $this->store->execute('DELETE FROM AuthSecondFactor WHERE userId=?', array($userId));
            $this->store->execute('UPDATE AuthSession SET revokedAt=UTC_TIMESTAMP(3) WHERE userId=? AND revokedAt IS NULL', array($userId));
            $this->store->execute('UPDATE User SET authVersion=authVersion+1 WHERE id=?', array($userId));
            $this->store->audit(array('id' => $userId), 'CONFIG_CHANGE', 'AuthSecondFactor', $userId,
                array('event' => 'MFA_OPERATOR_RESET', 'method' => 'LOCAL_CLI_RECOVERY', 'reason' => $reason));
            return array('status' => 'mfa_reset', 'sessionsRevoked' => TRUE);
        });
    }

    private function failure($row, $actor)
    {
        $expired = $row['lockedUntil'] !== NULL || !$row['lastFailedAt'] || strtotime($row['lastFailedAt'].' UTC') <= time() - 900;
        $count = $expired ? 1 : (int) $row['failureCount'] + 1;
        $this->store->execute('UPDATE AuthSecondFactor SET failureCount=?,lastFailedAt=UTC_TIMESTAMP(3),lockedUntil=? WHERE userId=?',
            array($count, $count >= 5 ? gmdate('Y-m-d H:i:s', time() + 900) : NULL, $actor['id']));
        $this->store->audit($actor, 'LOGIN_FAILED', 'AuthSecondFactor', $actor['id'], array('event' => 'MFA_VERIFICATION_FAILED'));
        return new Ppms_problem('MFA_VERIFICATION_FAILED', 403);
    }

    private function consume($row, $code)
    {
        if (!is_string($code) || strlen($code) > 64) { return FALSE; }
        $code = strtolower(trim($code));
        if (preg_match('/^[a-f0-9]{5}(?:-[a-f0-9]{5}){3}$/D', $code)) {
            $hashes = (array) $row['recoveryHashesJson'];
            $candidate = $this->recoveryHash($row['userId'], $code);
            foreach ($hashes as $index => $hash) {
                if (hash_equals($hash, $candidate)) {
                    unset($hashes[$index]);
                    $this->store->execute('UPDATE AuthSecondFactor SET recoveryHashesJson=?,updatedAt=UTC_TIMESTAMP(3) WHERE userId=?',
                        array(Ppms_values::json(array_values($hashes)), $row['userId']));
                    return TRUE;
                }
            }
            return FALSE;
        }
        $step = $this->matchStep($this->decrypt($row['secretCipher'], $row['userId']), $code, (int) $row['lastUsedStep']);
        if ($step === NULL) { return FALSE; }
        $this->store->execute('UPDATE AuthSecondFactor SET lastUsedStep=?,updatedAt=UTC_TIMESTAMP(3) WHERE userId=?', array($step, $row['userId']));
        return TRUE;
    }

    private function matchStep($secret, $code, $lastUsed)
    {
        if (!is_string($code) || !preg_match('/^[0-9]{6}$/D', trim($code))) { return NULL; }
        $step = intdiv(time(), 30);
        foreach (array($step, $step - 1, $step + 1) as $candidate) {
            if ($candidate > $lastUsed && hash_equals(self::totp($secret, $candidate * 30), trim($code))) { return $candidate; }
        }
        return NULL;
    }

    /** RFC 4226 dynamic truncation with RFC 6238's 30-second time counter. */
    public static function totp($secret, $seconds, $digits = 6)
    {
        $counter = intdiv($seconds, 30);
        $digest = hash_hmac('sha1', pack('N2', intdiv($counter, 4294967296), $counter % 4294967296), $secret, TRUE);
        $offset = ord($digest[19]) & 15;
        $number = unpack('N', substr($digest, $offset, 4))[1] & 0x7fffffff;
        return str_pad((string) ($number % (10 ** $digits)), $digits, '0', STR_PAD_LEFT);
    }

    private static function base32($bytes)
    {
        $alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'; $bits = 0; $buffer = 0; $output = '';
        foreach (unpack('C*', $bytes) as $byte) {
            $buffer = ($buffer << 8) | $byte; $bits += 8;
            while ($bits >= 5) { $bits -= 5; $output .= $alphabet[($buffer >> $bits) & 31]; }
            $buffer &= (1 << $bits) - 1;
        }
        if ($bits) { $output .= $alphabet[($buffer << (5 - $bits)) & 31]; }
        return $output;
    }

    private function key()
    {
        $key = (string) ppms_config('APP_ENCRYPTION_KEY');
        if (strlen($key) < 32 || !function_exists('openssl_encrypt')) { throw new Ppms_problem('MFA_CONFIGURATION_REQUIRED', 503); }
        return hash_hkdf('sha256', $key, 32, 'PPMS TOTP encryption v1');
    }
    private function encrypt($secret, $userId)
    {
        $nonce = random_bytes(12); $tag = '';
        $cipher = openssl_encrypt($secret, 'aes-256-gcm', $this->key(), OPENSSL_RAW_DATA, $nonce, $tag, 'ppms-mfa|'.$userId, 16);
        if ($cipher === FALSE) { throw new Ppms_problem('MFA_CONFIGURATION_REQUIRED', 503); }
        return '1.'.base64_encode($nonce.$tag.$cipher);
    }
    private function decrypt($stored, $userId)
    {
        $raw = is_string($stored) && substr($stored, 0, 2) === '1.' ? base64_decode(substr($stored, 2), TRUE) : FALSE;
        if ($raw === FALSE || strlen($raw) !== 48) { throw new Ppms_problem('MFA_CONFIGURATION_REQUIRED', 503); }
        $value = openssl_decrypt(substr($raw, 28), 'aes-256-gcm', $this->key(), OPENSSL_RAW_DATA,
            substr($raw, 0, 12), substr($raw, 12, 16), 'ppms-mfa|'.$userId);
        if ($value === FALSE) { throw new Ppms_problem('MFA_CONFIGURATION_REQUIRED', 503); }
        return $value;
    }
    private function recoveryHash($userId, $code) { return hash('sha256', 'ppms-mfa-recovery|'.$userId.'|'.$code); }
    private function recoveryCodes($userId)
    {
        $codes = array(); $hashes = array();
        for ($i = 0; $i < 10; $i++) {
            $code = implode('-', str_split(bin2hex(random_bytes(10)), 5));
            $codes[] = $code; $hashes[] = $this->recoveryHash($userId, $code);
        }
        $this->store->execute('UPDATE AuthSecondFactor SET recoveryHashesJson=? WHERE userId=?', array(Ppms_values::json($hashes), $userId));
        return $codes;
    }
    private function revokeOtherSessions($actor)
    {
        $this->store->execute('UPDATE AuthSession SET revokedAt=UTC_TIMESTAMP(3) WHERE userId=? AND id<>? AND revokedAt IS NULL', array($actor['id'], $actor['sessionId']));
        $this->store->execute('UPDATE User SET authVersion=authVersion+1,updatedAt=UTC_TIMESTAMP(3) WHERE id=?', array($actor['id']));
    }
}
