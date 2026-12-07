import { createCipheriv, createDecipheriv } from "node:crypto";

export const mode = "aead_aes256_gcm_rtpsize";

function headerSize(packet) {
  if (packet.length < 12 || packet[0] >> 6 !== 2) return 0;
  const size = 12 + (packet[0] & 15) * 4 + (packet[0] & 16 ? 4 : 0);
  return size <= packet.length ? size : 0;
}

export function encryptAudio(header, payload, key, counter) {
  const nonce = Buffer.alloc(12);
  nonce.writeUInt32BE(counter);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(header);
  return Buffer.concat([
    header,
    cipher.update(payload),
    cipher.final(),
    cipher.getAuthTag(),
    nonce.subarray(0, 4),
  ]);
}

export function decryptAudio(packet, key) {
  const size = headerSize(packet);
  if (!size || packet.length < size + 20) return null;
  const nonce = Buffer.alloc(12);
  packet.copy(nonce, 0, packet.length - 4);
  const decipher = createDecipheriv("aes-256-gcm", key, nonce);
  const header = packet.subarray(0, size);
  decipher.setAAD(header);
  decipher.setAuthTag(packet.subarray(packet.length - 20, packet.length - 4));
  return {
    header,
    payload: Buffer.concat([
      decipher.update(packet.subarray(size, packet.length - 20)),
      decipher.final(),
    ]),
    counter: nonce.readUInt32BE(0),
  };
}
