-- T-136: retire the Queue module. Destructive: every row in queues and queue_links is dropped.
DROP TABLE "queue_links";
DROP TABLE "queues";
DROP TYPE "QueueStatus";
