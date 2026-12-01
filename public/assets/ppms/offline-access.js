/** Local enforcement of server-issued offline access. The server still validates the signed proof. */
export const NEW_PASSPHRASE_MIN_LENGTH = 12;

export function offlineGrantAccess(grant, {userId, ppmFormId, context, now = Date.now()} = {}) {
  const denied = code => ({allowed:false,code,expiresAt:null});
  if (grant?.revoked || context?.accessRevoked) return denied('OFFLINE_ACCESS_REVOKED');
  if (!grant || grant.kind !== 'author' || typeof grant.authorProof !== 'string' || !grant.authorProof
      || typeof grant.deviceId !== 'string' || !grant.deviceId
      || !Number.isSafeInteger(Number(grant.leaseVersion)) || Number(grant.leaseVersion)<1
      || !Number.isSafeInteger(grant.expiresAt) || !Number.isSafeInteger(grant.issuedAt)
      || grant.expiresAt <= grant.issuedAt) return denied('OFFLINE_GRANT_REQUIRED');
  if (grant.userId !== userId || grant.ppmFormId !== ppmFormId
      || (context && (grant.deviceId !== context.deviceId
        || Number(grant.leaseVersion) !== Number(context.leaseVersion)))) return denied('OFFLINE_ACCESS_SCOPE_CHANGED');
  const expiresAt = grant.expiresAt * 1000;
  // A clock substantially earlier than the server's issuance time must not extend access.
  if (!Number.isFinite(now) || now < grant.issuedAt * 1000 - 300000)
    return {allowed:false,code:'OFFLINE_CLOCK_CHECK_REQUIRED',expiresAt};
  return {allowed:now < expiresAt,code:now < expiresAt ? null : 'OFFLINE_ACCESS_EXPIRED',expiresAt};
}
