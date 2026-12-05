/**
 * A PowOS app's finished video into the phone's gallery (Movies/PowOS): the blob in base64 chunks over the bridge
 * (gallery.save, PageFiles.kt), in order, the last one naming it. Resolves the gallery entry's content URI; rejects
 * where the host has no gallery (the desktop, an older APK) - the app offers its own download then.
 */
import { powos } from "../bridge.ts";

const CHUNK = 768 * 1024; // bytes per call: ~1 MB of base64, small enough for one bridge message

function base64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

export async function saveVideo(name: string, blob: Blob, onProgress?: (done: number) => void): Promise<string> {
  const save = powos.gallery?.save;
  if (!save) throw new Error("no gallery on this device");
  const id = `v${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const mime = blob.type.split(";")[0] || "video/mp4";
  for (let at = 0; at < blob.size || at === 0; at += CHUNK) {
    const bytes = new Uint8Array(await blob.slice(at, at + CHUNK).arrayBuffer());
    const last = at + CHUNK >= blob.size;
    const uri = await save({ id, data: base64(bytes), first: at === 0, name: last ? name : null, mime });
    onProgress?.(Math.min(1, (at + CHUNK) / Math.max(1, blob.size)));
    if (last) return uri ?? "";
  }
  return "";
}
