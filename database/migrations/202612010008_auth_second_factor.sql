-- Optional per-account TOTP. Existing passwords, accounts and grants are preserved.
CREATE TABLE IF NOT EXISTS AuthSecondFactor (
    userId VARCHAR(191) NOT NULL PRIMARY KEY,
    secretCipher TEXT NULL,
    pendingCipher TEXT NULL,
    pendingExpiresAt DATETIME(3) NULL,
    enabledAt DATETIME(3) NULL,
    lastUsedStep BIGINT NOT NULL DEFAULT -1,
    recoveryHashesJson JSON NULL,
    failureCount INT NOT NULL DEFAULT 0,
    lastFailedAt DATETIME(3) NULL,
    lockedUntil DATETIME(3) NULL,
    updatedAt DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    CONSTRAINT fk_second_factor_user FOREIGN KEY (userId) REFERENCES User(id) ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;
