import { Readable, addAbortSignal } from "node:stream";
import { getDriveV3 } from "@/lib/google-drive-admin";

const GOOGLE_APPS_EXPORT: Record<string, { mime: string; ext: string }> = {
  "application/vnd.google-apps.document": {
    mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    ext: ".docx",
  },
  "application/vnd.google-apps.spreadsheet": {
    mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    ext: ".xlsx",
  },
  "application/vnd.google-apps.presentation": {
    mime: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    ext: ".pptx",
  },
  "application/vnd.google-apps.drawing": {
    mime: "application/pdf",
    ext: ".pdf",
  },
};

export function sanitizeDownloadName(name: string): string {
  const n = name.replace(/[/\\?%*:|"<>]/g, "_").trim().slice(0, 200);
  return n.length > 0 ? n : "download";
}

function ensureExt(name: string, ext: string): string {
  const lower = name.toLowerCase();
  if (lower.endsWith(ext.toLowerCase())) return name;
  return `${name}${ext}`;
}

export type ExplorerDownloadSource = {
  fileName: string;
  mimeType: string;
  open: (signal?: AbortSignal) => Promise<Readable>;
};

/** Resolve the name/type up front without downloading the file. */
export async function prepareExplorerDownload(
  driveFileId: string,
  opts?: { nameHint?: string | null; mimeHint?: string | null; signal?: AbortSignal }
): Promise<ExplorerDownloadSource> {
  const drive = getDriveV3();
  const meta = await drive.files.get({
    fileId: driveFileId, fields: "id,name,mimeType", supportsAllDrives: true,
  }, { signal: opts?.signal });
  const mime = String(meta.data.mimeType ?? opts?.mimeHint ?? "application/octet-stream");
  const baseName = sanitizeDownloadName(String(meta.data.name ?? opts?.nameHint ?? "download"));
  const exportSpec = GOOGLE_APPS_EXPORT[mime];

  if (!exportSpec && mime.startsWith("application/vnd.google-apps.")) {
    throw new Error("UNSUPPORTED_GOOGLE_FILE");
  }
  return {
    fileName: exportSpec ? ensureExt(baseName, exportSpec.ext) : baseName,
    mimeType: exportSpec?.mime ?? mime,
    open: async (signal) => {
      signal?.throwIfAborted();
      const response = exportSpec
        ? await drive.files.export({ fileId: driveFileId, mimeType: exportSpec.mime }, { responseType: "stream", signal })
        : await drive.files.get({ fileId: driveFileId, alt: "media", supportsAllDrives: true }, { responseType: "stream", signal });
      const stream = (response as { data?: Readable }).data;
      if (!stream || typeof stream.pipe !== "function" || typeof stream.destroy !== "function") {
        throw new Error("STREAM_FAILED");
      }
      return signal ? addAbortSignal(signal, stream) : stream;
    },
  };
}

/** Count bytes rather than chunks, to avoid a large queue with Drive media chunks. */
export function asDownloadStream(stream: Readable) {
  return Readable.toWeb(stream, {
    strategy: { highWaterMark: 64 * 1024, size: (chunk: Uint8Array) => chunk.byteLength },
  }) as ReadableStream<Uint8Array>;
}

export function attachmentDownloadHeaders(
  fileName: string,
  mimeType?: string
): Record<string, string> {
  const enc = encodeURIComponent(fileName);
  return {
    "Content-Type": mimeType || "application/octet-stream",
    "Content-Disposition": `attachment; filename*=UTF-8''${enc}`,
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "private, no-cache",
  };
}
