"use client"
import { tasks } from './tasks';

function collectTransferables(out: unknown): Transferable[] {
  if (!out || typeof out !== 'object') return [];
  const buffers = new Set<ArrayBuffer>();
  const addBuffer = (buf: ArrayBufferLike | undefined) => {
    if (buf instanceof ArrayBuffer && buf.byteLength > 0) {
      buffers.add(buf);
    }
  };
  if (out instanceof ArrayBuffer) {
    addBuffer(out);
  } else if (ArrayBuffer.isView(out)) {
    addBuffer(out.buffer);
  } else {
    for (const val of Object.values(out as Record<string, unknown>)) {
      if (val instanceof ArrayBuffer) {
        addBuffer(val);
      } else if (ArrayBuffer.isView(val)) {
        addBuffer(val.buffer);
      }
    }
  }
  return Array.from(buffers);
}

self.onmessage = async ({ data: { task, data } }) => {
  try {
    const out = await (tasks as any)[task](data);
    const transfer = collectTransferables(out);
    self.postMessage({ out }, { transfer });
  } catch (e) {
    self.postMessage({ err: String(e) });
  }
};