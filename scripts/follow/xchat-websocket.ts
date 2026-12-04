import type { ChatEvent } from './activity-stream.ts';

type Field = Buffer | Map<number, Field> | undefined;
const numericId = /^\d{1,19}$/;

/** X Chat wraps its Thrift binary MessageEvent in field 1 of the WS envelope. */
export function parseXChatFrame(payload: string | Buffer, accountId: string): (ChatEvent & { occurredAt: number }) | null {
  if (!Buffer.isBuffer(payload) || payload.length < 8 || payload.length > 1024 * 1024 || payload[0] !== 12) return null;
  const bytes = payload;
  let offset = 0;
  function take(length: number) {
    if (length < 0 || offset + length > bytes.length) throw new Error('Truncated Thrift value');
    const start = offset;
    offset += length;
    return bytes.subarray(start, offset);
  }
  function value(type: number, depth: number): Field {
    if (depth > 24) throw new Error('Nested Thrift value');
    switch (type) {
      case 2: case 3: take(1); return;
      case 6: take(2); return;
      case 8: take(4); return;
      case 4: case 10: take(8); return;
      case 11: return take(take(4).readInt32BE());
      case 12: {
        const fields = new Map<number, Field>();
        for (;;) {
          const fieldType = take(1)[0];
          if (fieldType === 0) return fields;
          const id = take(2).readInt16BE();
          if (fields.has(id)) throw new Error('Duplicate Thrift field');
          fields.set(id, value(fieldType, depth + 1));
        }
      }
      case 13: case 14: case 15: {
        const first = take(1)[0], second = type === 13 ? take(1)[0] : null;
        const count = take(4).readInt32BE();
        if (count < 0 || count > bytes.length - offset) throw new Error('Invalid Thrift collection');
        for (let index = 0; index < count; index++) {
          value(first, depth + 1);
          if (second !== null) value(second, depth + 1);
        }
        return;
      }
      default: throw new Error('Unknown Thrift type');
    }
  }
  const string = (fields: Map<number, Field>, id: number) => {
    const item = fields.get(id);
    return Buffer.isBuffer(item) ? item.toString('utf8') : '';
  };
  try {
    const envelope = value(12, 0) as Map<number, Field>;
    if (offset !== bytes.length) return null;
    const event = envelope.get(1);
    if (!(event instanceof Map)) return null;
    const sequence = string(event, 1), messageId = string(event, 2), senderId = string(event, 3), conversationId = string(event, 4), timestamp = string(event, 6);
    const participants = conversationId.split(':');
    if (!numericId.test(sequence) || !/^[0-9a-f-]{1,64}$/i.test(messageId) || !numericId.test(senderId) || !/^\d{13}$/.test(timestamp) || senderId === accountId ||
      participants.length !== 2 || !participants.includes(accountId) || !participants.includes(senderId)) return null;
    const details = event.get(7);
    const message = details instanceof Map ? details.get(1) : null;
    // Other union branches are control events (for example receipts and typing).
    if (!(message instanceof Map) || !Buffer.isBuffer(message.get(100))) return null;
    return { eventId: messageId, messageId, accountId, senderId, conversationId, occurredAt: Number(timestamp) };
  } catch {
    return null;
  }
}
