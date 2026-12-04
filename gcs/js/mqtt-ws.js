// MQTT 3.1.1 subscriber over a WebSocket. No build step.

export function openMqtt(url, topics, onMessage, onClose) {
  let closed = false;
  let pingTimer = 0;
  const ws = new WebSocket(url, ["mqtt"]);
  ws.binaryType = "arraybuffer";

  ws.onopen = () => {
    ws.send(connectPacket(`gcs${Math.random().toString(16).slice(2, 10)}`));
  };

  ws.onmessage = (event) => {
    const bytes = event.data instanceof ArrayBuffer ? new Uint8Array(event.data) : null;
    if (!bytes) return;
    eachPacket(bytes, (packet) => {
      const type = packet[0] >> 4;
      if (type === 2) {
        const code = packet[packet.length - 1];
        if (code !== 0) {
          ws.close();
          return;
        }
        if (topics.length) ws.send(subscribePacket(topics));
        pingTimer = window.setInterval(() => {
          if (ws.readyState === WebSocket.OPEN) ws.send(new Uint8Array([0xc0, 0x00]));
        }, 20000);
      } else if (type === 3) {
        const published = decodePublish(packet);
        if (published) onMessage(published.topic, published.payload);
      }
    });
  };

  const finish = () => {
    if (closed) return;
    closed = true;
    window.clearInterval(pingTimer);
    onClose();
  };
  ws.onerror = () => {
    ws.close();
  };
  ws.onclose = finish;

  return {
    close() {
      closed = true;
      window.clearInterval(pingTimer);
      ws.close();
    },
  };
}

function eachPacket(bytes, visit) {
  let offset = 0;
  while (offset < bytes.length) {
    const remaining = decodeRemaining(bytes, offset + 1);
    if (!remaining) return;
    const end = remaining.pos + remaining.value;
    if (end > bytes.length) return;
    visit(bytes.subarray(offset, end));
    offset = end;
  }
}

function connectPacket(clientId) {
  const payload = utf8Field(clientId);
  const header = new Uint8Array([
    0x00, 0x04, 0x4d, 0x51, 0x54, 0x54,
    0x04,
    0x02,
    0x00, 0x3c,
  ]);
  return packet(0x10, concat(header, payload));
}

function subscribePacket(topics) {
  const parts = [new Uint8Array([0x00, 0x01])];
  for (const topic of topics) {
    parts.push(utf8Field(topic));
    parts.push(new Uint8Array([0]));
  }
  return packet(0x82, concat(...parts));
}

function decodePublish(packet) {
  const remaining = decodeRemaining(packet, 1);
  if (!remaining) return null;
  let cursor = remaining.pos;
  if (cursor + 2 > packet.length) return null;
  const topicLength = (packet[cursor] << 8) | packet[cursor + 1];
  cursor += 2;
  const topic = new TextDecoder().decode(packet.subarray(cursor, cursor + topicLength));
  cursor += topicLength;
  const qos = (packet[0] >> 1) & 0x03;
  if (qos > 0) cursor += 2;
  const payload = new TextDecoder().decode(packet.subarray(cursor, remaining.pos + remaining.value));
  return { topic, payload };
}

function decodeRemaining(bytes, offset) {
  let multiplier = 1;
  let value = 0;
  let pos = offset;
  for (let i = 0; i < 4; i += 1) {
    if (pos >= bytes.length) return null;
    const byte = bytes[pos];
    pos += 1;
    value += (byte & 127) * multiplier;
    if ((byte & 128) === 0) return { value, pos };
    multiplier *= 128;
  }
  return null;
}

function packet(type, body) {
  const length = remainingBytes(body.length);
  const out = new Uint8Array(1 + length.length + body.length);
  out[0] = type;
  out.set(length, 1);
  out.set(body, 1 + length.length);
  return out;
}

function remainingBytes(value) {
  const bytes = [];
  do {
    let digit = value % 128;
    value = Math.floor(value / 128);
    if (value > 0) digit |= 0x80;
    bytes.push(digit);
  } while (value > 0);
  return new Uint8Array(bytes);
}

function utf8Field(text) {
  const body = new TextEncoder().encode(text);
  const out = new Uint8Array(2 + body.length);
  out[0] = body.length >> 8;
  out[1] = body.length & 0xff;
  out.set(body, 2);
  return out;
}

function concat(...parts) {
  const size = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(size);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}
