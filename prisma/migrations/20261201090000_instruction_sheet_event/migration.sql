-- ADR 0058: Portal Bot line with the Instruction Sheet link, written when a project is imported from KAM.
ALTER TYPE "WorkEventType" ADD VALUE IF NOT EXISTS 'INSTRUCTION_SHEET';
