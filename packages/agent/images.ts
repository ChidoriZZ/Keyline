import type { ImageContent } from "@earendil-works/pi-ai";
import type { Artifact } from "./protocol.ts";
import type { AgentStore } from "./store.ts";

const MAX_MODEL_IMAGE_BYTES = 4 * 1024 * 1024;
const MAX_IMAGE_EDGE = 2_048;

function dimensions(data: Buffer, mimeType: string): [number, number] | undefined {
  if (mimeType === "image/png" && data.length >= 24 &&
      data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) &&
      data.toString("ascii", 12, 16) === "IHDR") return [data.readUInt32BE(16), data.readUInt32BE(20)];

  if (mimeType === "image/webp" && data.length >= 30 &&
      data.toString("ascii", 0, 4) === "RIFF" && data.toString("ascii", 8, 12) === "WEBP") {
    const encoding = data.toString("ascii", 12, 16);
    if (encoding === "VP8X" && !(data[20] & 2)) return [1 + data.readUIntLE(24, 3), 1 + data.readUIntLE(27, 3)];
    if (encoding === "VP8L" && data[20] === 0x2f) {
      const bits = data.readUInt32LE(21);
      return [(bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1];
    }
    if (encoding === "VP8 " && data.readUIntLE(23, 3) === 0x2a019d) {
      return [data.readUInt16LE(26) & 0x3fff, data.readUInt16LE(28) & 0x3fff];
    }
  }

  if (mimeType === "image/jpeg" && data[0] === 0xff && data[1] === 0xd8) {
    for (let cursor = 2; cursor + 3 < data.length;) {
      if (data[cursor++] !== 0xff) return;
      while (data[cursor] === 0xff) cursor++;
      const marker = data[cursor++];
      if (cursor + 1 >= data.length || marker === 0xd9 || marker === 0xda) return;
      const size = data.readUInt16BE(cursor);
      if (size < 2 || cursor + size > data.length) return;
      if (size >= 7 && [0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(marker)) {
        return [data.readUInt16BE(cursor + 5), data.readUInt16BE(cursor + 3)];
      }
      cursor += size;
    }
  }
}

export function modelImage(store: AgentStore, artifact: Artifact): ImageContent | undefined {
  if (artifact.size < 1 || artifact.size > MAX_MODEL_IMAGE_BYTES || !artifact.mimeType.startsWith("image/")) return;
  const { buffer } = store.readArtifact(artifact.id, 0, artifact.size, MAX_MODEL_IMAGE_BYTES);
  const edges = dimensions(buffer, artifact.mimeType);
  if (!edges || edges.some((edge) => edge < 1 || edge > MAX_IMAGE_EDGE)) return;
  return { type: "image", data: buffer.toString("base64"), mimeType: artifact.mimeType };
}
