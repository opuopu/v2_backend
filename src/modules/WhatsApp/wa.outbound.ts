// ADR 0140 §8: queues a saved QUEUED dc_messages row for the `dc-send` job (pg-boss, singletonKey = message id).
// Placeholder until T-418 builds the WhatsApp sender.

export const enqueueDcSend = async (messageId: bigint): Promise<void> => {
  // TODO(T-418): enqueue the dc-send job for this message.
  throw new Error(`WhatsApp sending is not built yet (message ${messageId})`);
};
