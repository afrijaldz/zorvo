import { invoke } from "@tauri-apps/api/core";
import { parseFileContent, type FileContent } from "./file-content";

/**
 * Reads a file the user attached, which may lie outside every workspace
 * (`read_attachment_file`): text, or why it is not shown.
 */
export async function readAttachmentFile(path: string): Promise<FileContent> {
  return parseFileContent(await invoke("read_attachment_file", { path }));
}

/**
 * The bytes of an attached image or PDF (`read_attachment_preview`). The backend answers with raw
 * bytes, an ArrayBuffer; anything else is an error, not a guess.
 */
export async function readAttachmentPreview(path: string): Promise<Uint8Array<ArrayBuffer>> {
  const bytes: unknown = await invoke("read_attachment_preview", { path });
  if (bytes instanceof ArrayBuffer) return new Uint8Array(bytes);
  if (bytes instanceof Uint8Array) return new Uint8Array(bytes);
  throw new Error("Unexpected file contents from the backend");
}
