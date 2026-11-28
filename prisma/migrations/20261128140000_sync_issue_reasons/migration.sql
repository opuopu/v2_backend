-- Two problems that flag a row without stopping it (ADR 0020).
ALTER TYPE "SyncIssueReason" ADD VALUE 'MISSING_INSTRUCTION_SHEET';
ALTER TYPE "SyncIssueReason" ADD VALUE 'BAD_AMOUNT';
