<?php
define('BASEPATH', __DIR__);
require __DIR__.'/../application/libraries/Ppms_mfa_service.php';
// RFC 6238 Appendix B SHA-1 vectors exercise counters beyond 32 bits as well.
$vectors = array(59 => '94287082', 1111111109 => '07081804', 1111111111 => '14050471',
    1234567890 => '89005924', 2000000000 => '69279037', 20000000000 => '65353130');
foreach ($vectors as $seconds => $expected) {
    if (!hash_equals($expected, Ppms_mfa_service::totp('12345678901234567890', $seconds, 8))) {
        fwrite(STDERR, 'RFC 6238 vector failed'.PHP_EOL); exit(1);
    }
}
echo 'Six RFC 6238 SHA-1 vectors passed.'.PHP_EOL;
