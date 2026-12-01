<?php
defined('BASEPATH') OR exit('No direct script access allowed');
require_once __DIR__.'/Ppms_values.php';

class Ppms_device_service
{
    private $store;
    private $auth;
    private $credentials = array();
    public function __construct()
    {
        $ci =& get_instance();
        $ci->load->library('ppms_auth_service');
        $this->store = $ci->ppms_store;
        $this->auth = $ci->ppms_auth_service;
    }
    public function register($actor, $input)
    {
        $uuid = Ppms_values::text($input, 'deviceUuid');
        if (strpos($uuid, 'web-api:') === 0) { throw new Ppms_problem('RESERVED_DEVICE_IDENTIFIER'); }
        $name = Ppms_values::text($input, 'displayName');
        return $this->store->transaction(function () use ($actor, $uuid, $name) {
            $existing = $this->store->row('SELECT * FROM ClientDevice WHERE deviceUuid=? ORDER BY registeredAt LIMIT 1 FOR UPDATE', array($uuid));
            if ($existing) {
                if ($existing['userId'] !== $actor['id'] && $actor['role'] !== 'ADMIN') { throw new Ppms_problem('DEVICE_ALREADY_REGISTERED', 409); }
                if ($existing['revokedAt']) { throw new Ppms_problem('DEVICE_REVOKED', 403); }
                return array('id' => $existing['id'], 'deviceUuid' => $uuid);
            }
            $id = Ppms_values::id();
            $this->store->insert('ClientDevice', array('id' => $id, 'userId' => $actor['id'], 'deviceUuid' => $uuid, 'displayName' => $name));
            $token = bin2hex(random_bytes(32));
            $this->store->insert('ClientDeviceCredential', array('deviceId' => $id, 'tokenHash' => hash('sha256', $token), 'updatedAt' => Ppms_values::now()));
            $this->store->audit($actor, 'DEVICE_REGISTERED', 'ClientDevice', $id);
            return array('id' => $id, 'deviceUuid' => $uuid, 'deviceToken' => $token);
        });
    }
    public function listing($actor, $input = array())
    {
        $limit = min(100, max(1, (int) ($input['limit'] ?? 50)));
        $where = 'd.id>? AND (d.platform IS NULL OR d.platform<>\'WEB_API\')';
        $parameters = array((string) ($input['afterId'] ?? ''));
        if ($actor['role'] !== 'ADMIN') { $where .= ' AND d.userId=?'; $parameters[] = $actor['id']; }
        $parameters[] = $limit + 1;
        $items = $this->store->rows('SELECT d.id,d.deviceUuid,d.displayName,d.userId,d.registeredAt,d.lastSeenAt,d.revokedAt
            FROM ClientDevice d WHERE '.$where.' ORDER BY d.id LIMIT ?', $parameters);
        $more = count($items) > $limit;
        if ($more) { array_pop($items); }
        foreach ($items as &$item) {
            $item['leases'] = $this->store->rows('SELECT ppmFormId,leaseVersion,revokedAt AS leaseRevokedAt FROM PpmFormDeviceLease WHERE deviceId=? ORDER BY ppmFormId', array($item['id']));
        }
        unset($item);
        return array('items' => $items, 'hasMore' => $more, 'nextAfterId' => $more ? end($items)['id'] : NULL);
    }
    public function assignUser($actor, $form, $userId, $input)
    {
        $this->auth->admin($actor);
        if (isset($input['isActive']) && !is_bool($input['isActive'])) { throw new Ppms_problem('PERMISSION_MUST_BE_BOOLEAN'); }
        $values = array('isActive' => (int) ($input['isActive'] ?? TRUE));
        foreach (array('canView', 'canCreate', 'canEdit', 'canPublish') as $key) {
            if (isset($input[$key]) && !is_bool($input[$key])) { throw new Ppms_problem('PERMISSION_MUST_BE_BOOLEAN'); }
            $values[$key] = (int) ($input[$key] ?? FALSE);
        }
        return $this->store->transaction(function () use ($actor, $form, $userId, $values) {
            $this->store->lockForm($form);
            $this->auth->user($userId);
            $this->store->execute('INSERT INTO PersonnelPpmAssignment (id,userId,ppmFormId,isActive,canView,canCreate,canEdit,canPublish,updatedAt)
                VALUES (?,?,?,?,?,?,?,?,UTC_TIMESTAMP(3)) ON DUPLICATE KEY UPDATE isActive=VALUES(isActive),canView=VALUES(canView),canCreate=VALUES(canCreate),canEdit=VALUES(canEdit),canPublish=VALUES(canPublish),updatedAt=UTC_TIMESTAMP(3)',
                array(Ppms_values::id(), $userId, $form, $values['isActive'], $values['canView'], $values['canCreate'], $values['canEdit'], $values['canPublish']));
            $this->store->audit($actor, 'PERMISSION_CHANGE', 'PersonnelPpmAssignment', $userId, $values, array('ppmFormId' => $form));
            return array('userId' => $userId, 'ppmFormId' => $form) + $values;
        });
    }
    public function assignLease($actor, $form, $input)
    {
        $this->auth->admin($actor);
        $deviceId = Ppms_values::text($input, 'deviceId');
        $expected = Ppms_values::integer($input, 'expectedLeaseVersion');
        return $this->deviceLocks(array($deviceId), function () use ($actor, $form, $input, $deviceId, $expected) {
            return $this->store->transaction(function () use ($actor, $form, $input, $deviceId, $expected) {
                $this->store->lockForm($form);
                $old = $this->store->row('SELECT * FROM PpmFormDeviceLease WHERE ppmFormId=? AND deviceId=? FOR UPDATE', array($form, $deviceId));
                if (($old ? $old['leaseVersion'] : 0) !== $expected) { throw new Ppms_problem('LEASE_VERSION_CHANGED', 409); }
                if ($old) {
                    if (($input['reconciled'] ?? FALSE) !== TRUE) { throw new Ppms_problem('RECONCILIATION_REQUIRED', 409); }
                    Ppms_values::text($input, 'reason', 2000);
                    if ($this->store->row("SELECT id FROM SyncDailyBatch WHERE ppmFormId=? AND deviceId=? AND status='PUSHING' LIMIT 1", array($form, $deviceId))) {
                        throw new Ppms_problem('SYNC_BATCH_IN_PROGRESS', 409);
                    }
                }
                $device = $this->store->row('SELECT id FROM ClientDevice WHERE id=? AND revokedAt IS NULL FOR UPDATE', array($deviceId));
                if (!$device) { throw new Ppms_problem('DEVICE_UNAVAILABLE', 403); }
                $version = $expected + 1;
                $this->store->execute('INSERT INTO PpmFormDeviceLease (ppmFormId,deviceId,leaseVersion,updatedAt)
                    VALUES (?,?,?,UTC_TIMESTAMP(3)) ON DUPLICATE KEY UPDATE deviceId=VALUES(deviceId),leaseVersion=VALUES(leaseVersion),revokedAt=NULL,assignedAt=UTC_TIMESTAMP(3),updatedAt=UTC_TIMESTAMP(3)', array($form, $deviceId, $version));
                $this->store->execute('DELETE FROM SyncFormPullCursor WHERE deviceId=? AND ppmFormId=?', array($deviceId, $form));
                $this->store->audit($actor, 'CONFIG_CHANGE', 'PpmFormDeviceLease', $form,
                    array('deviceId' => $deviceId, 'leaseVersion' => $version, 'reason' => $input['reason'] ?? 'Initial assignment'), array('ppmFormId' => $form, 'deviceId' => $deviceId));
                return array('ppmFormId' => $form, 'deviceId' => $deviceId, 'leaseVersion' => $version);
            });
        });
    }
    public function lease($form, $deviceId, $version)
    {
        $token = $this->credentials[$deviceId] ?? NULL;
        if (!is_string($token) || !preg_match('/^[a-f0-9]{64}$/D', $token)) { throw new Ppms_problem('DEVICE_AUTHENTICATION_REQUIRED', 403); }
        $lease = $this->store->row('SELECT l.* FROM PpmFormDeviceLease l JOIN ClientDevice d ON d.id=l.deviceId
            JOIN ClientDeviceCredential c ON c.deviceId=d.id WHERE l.ppmFormId=? AND l.deviceId=? AND c.tokenHash=?
            AND l.revokedAt IS NULL AND d.revokedAt IS NULL', array($form, $deviceId, hash('sha256', $token)));
        if (!$lease || $lease['leaseVersion'] !== $version) { throw new Ppms_problem('DEVICE_LEASE_INVALID', 403); }
        return $lease;
    }
    public function credential($deviceId, $token)
    {
        if (is_string($deviceId)) { $this->credentials[$deviceId] = $token; }
    }
    public function rotateCredential($actor, $deviceId, $input)
    {
        $this->auth->admin($actor);
        $reason = Ppms_values::text($input, 'reason', 2000);
        return $this->deviceLocks(array($deviceId), function () use ($actor, $deviceId, $reason) {
            return $this->store->transaction(function () use ($actor, $deviceId, $reason) {
                $leases = $this->store->rows('SELECT ppmFormId FROM PpmFormDeviceLease WHERE deviceId=? ORDER BY ppmFormId', array($deviceId));
                foreach ($leases as $lease) { $this->store->lockForm($lease['ppmFormId']); }
                if (!$this->store->row('SELECT id FROM ClientDevice WHERE id=? AND revokedAt IS NULL FOR UPDATE', array($deviceId))) { throw new Ppms_problem('DEVICE_UNAVAILABLE', 403); }
                $token = bin2hex(random_bytes(32));
                $this->store->execute('INSERT INTO ClientDeviceCredential (deviceId,tokenHash,updatedAt) VALUES (?,?,UTC_TIMESTAMP(3))
                    ON DUPLICATE KEY UPDATE tokenHash=VALUES(tokenHash),updatedAt=UTC_TIMESTAMP(3)', array($deviceId, hash('sha256', $token)));
                $this->store->execute('UPDATE PpmFormDeviceLease SET leaseVersion=leaseVersion+1,updatedAt=UTC_TIMESTAMP(3) WHERE deviceId=?', array($deviceId));
                $this->store->audit($actor, 'CONFIG_CHANGE', 'ClientDeviceCredential', $deviceId,
                    array('reason' => $reason, 'forms' => array_column($leases, 'ppmFormId')), array('deviceId' => $deviceId));
                $leases = $this->store->rows('SELECT ppmFormId,leaseVersion FROM PpmFormDeviceLease WHERE deviceId=? ORDER BY ppmFormId', array($deviceId));
                return array('id' => $deviceId, 'deviceToken' => $token, 'lease' => $leases[0] ?? NULL, 'leases' => $leases);
            });
        });
    }
    public function grant($actor, $input)
    {
        $form = Ppms_values::text($input, 'ppmFormId');
        $device = Ppms_values::text($input, 'deviceId');
        $version = Ppms_values::integer($input, 'leaseVersion', 1);
        return $this->store->transaction(function () use ($actor, $form, $device, $version) {
            $this->store->lockForm($form);
            $this->auth->access($actor, $form);
            $this->lease($form, $device, $version);
            if ($this->store->setting('offline.enabled', TRUE) !== TRUE) { throw new Ppms_problem('OFFLINE_ACCESS_DISABLED', 403); }
            $hours = max(1, min(168, (int) $this->store->setting('offline.maxAccessHours', 24)));
            $claims = array('kind' => 'author', 'userId' => $actor['id'], 'ppmFormId' => $form, 'deviceId' => $device,
                'leaseVersion' => $version, 'authVersion' => (int) ($actor['authVersion'] ?? 1), 'issuedAt' => time(), 'expiresAt' => time() + $hours * 3600);
            $proof = $this->sign($claims);
            $this->store->execute('UPDATE ClientDevice SET offlineAccessIssuedAt=UTC_TIMESTAMP(3),offlineAccessExpiresAt=?,lastSeenAt=UTC_TIMESTAMP(3) WHERE id=?', array(gmdate('Y-m-d H:i:s', $claims['expiresAt']), $device));
            return $claims + array('authorProof' => $proof, 'plantTimezone' => ppms_config('PLANT_TIMEZONE', 'Asia/Manila'),
                'maxBatchSize' => max(1, min(500, (int) $this->store->setting('sync.batchSize', 50))));
        });
    }
    public function author($uploader, $mutation, $form, $device, $version)
    {
        $id = Ppms_values::text($mutation, 'userId');
        if (isset($mutation['authorProof'])) {
            $claims = $this->verify($mutation['authorProof'], 'author');
            if (($claims['userId'] ?? NULL) !== $id || ($claims['ppmFormId'] ?? NULL) !== $form
                || ($claims['deviceId'] ?? NULL) !== $device || ($claims['leaseVersion'] ?? NULL) !== $version) {
                throw new Ppms_problem('AUTHOR_PROOF_MISMATCH', 403);
            }
        } elseif ($id !== $uploader['id']) {
            throw new Ppms_problem('AUTHOR_PROOF_REQUIRED', 403);
        }
        $user = $this->auth->user($id);
        if (isset($claims) && (int) ($claims['authVersion'] ?? 1) !== (int) ($user['authVersion'] ?? 1)) {
            throw new Ppms_problem('AUTHOR_ACCESS_REVOKED', 403);
        }
        return $user;
    }
    public function revoke($actor, $id, $input)
    {
        $this->auth->admin($actor);
        $reason = Ppms_values::text($input, 'reason', 2000);
        return $this->deviceLocks(array($id), function () use ($actor, $id, $reason) {
            return $this->store->transaction(function () use ($actor, $id, $reason) {
                $leases = $this->store->rows('SELECT ppmFormId FROM PpmFormDeviceLease WHERE deviceId=? ORDER BY ppmFormId', array($id));
                foreach ($leases as $lease) { $this->store->lockForm($lease['ppmFormId']); }
                $device = $this->store->row('SELECT id FROM ClientDevice WHERE id=? FOR UPDATE', array($id));
                if (!$device) { throw new Ppms_problem('DEVICE_NOT_FOUND', 404); }
                $this->store->execute('UPDATE ClientDevice SET revokedAt=UTC_TIMESTAMP(3),offlineAccessExpiresAt=UTC_TIMESTAMP(3) WHERE id=?', array($id));
                $this->store->execute('UPDATE PpmFormDeviceLease SET revokedAt=UTC_TIMESTAMP(3),leaseVersion=leaseVersion+1,updatedAt=UTC_TIMESTAMP(3) WHERE deviceId=? AND revokedAt IS NULL', array($id));
                $this->store->audit($actor, 'DEVICE_REVOKED', 'ClientDevice', $id,
                    array('reason' => $reason, 'forms' => array_column($leases, 'ppmFormId')), array('deviceId' => $id));
                return array('id' => $id, 'status' => 'REVOKED');
            });
        });
    }
    /** Device locks precede sorted form locks, so assignment cannot race credential rotation/revocation. */
    private function deviceLocks($devices, callable $work)
    {
        $devices = array_unique($devices); sort($devices, SORT_STRING); $locks = array();
        try {
            foreach ($devices as $id) {
                $lock = 'ppms-device-'.substr(hash('sha256', $id), 0, 40);
                if ((int) $this->store->row('SELECT GET_LOCK(?,10) AS acquired', array($lock))['acquired'] !== 1) {
                    throw new Ppms_problem('DEVICE_CONFIGURATION_BUSY', 409);
                }
                $locks[] = $lock;
            }
            return $work();
        } finally {
            foreach (array_reverse($locks) as $lock) { $this->store->row('SELECT RELEASE_LOCK(?) AS released', array($lock)); }
        }
    }
    public function sign($claims)
    {
        $key = ppms_config('APP_ENCRYPTION_KEY');
        if (strlen($key) < 32) { throw new Ppms_problem('SIGNING_KEY_NOT_CONFIGURED', 503); }
        $payload = rtrim(strtr(base64_encode(Ppms_values::json($claims)), '+/', '-_'), '=');
        return $payload.'.'.hash_hmac('sha256', $payload, $key);
    }
    public function verify($token, $kind)
    {
        if (!is_string($token) || strlen($token) > ($kind === 'bootstrap' ? 65536 : 4096)) { throw new Ppms_problem('INVALID_PROOF', 403); }
        $parts = explode('.', $token);
        $key = ppms_config('APP_ENCRYPTION_KEY');
        if (strlen($key) < 32 || count($parts) !== 2 || !hash_equals(hash_hmac('sha256', $parts[0], $key), $parts[1])) {
            throw new Ppms_problem('INVALID_PROOF', 403);
        }
        $claims = json_decode(base64_decode(strtr($parts[0], '-_', '+/'), TRUE), TRUE);
        if (!is_array($claims) || ($claims['kind'] ?? NULL) !== $kind || ($claims['expiresAt'] ?? 0) <= time()) {
            throw new Ppms_problem('PROOF_EXPIRED_OR_INVALID', 403);
        }
        return $claims;
    }
}
