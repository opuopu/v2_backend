-- CreateTable
CREATE TABLE "chat_pins" (
    "userId" UUID NOT NULL,
    "projectId" UUID NOT NULL,
    "pinnedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "chat_pins_pkey" PRIMARY KEY ("userId","projectId")
);

-- CreateIndex
CREATE INDEX "chat_pins_projectId_idx" ON "chat_pins"("projectId");

-- AddForeignKey
ALTER TABLE "chat_pins" ADD CONSTRAINT "chat_pins_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "chat_pins" ADD CONSTRAINT "chat_pins_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;
