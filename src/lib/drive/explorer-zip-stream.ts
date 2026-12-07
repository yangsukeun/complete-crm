import { Readable } from "node:stream";
import { ZipFile } from "yazl";
import { asDownloadStream, type ExplorerDownloadSource } from "./explorer-download";

export type StreamedArchiveEntry =
  | { path: string; kind: "folder" }
  | { path: string; kind: "file"; source: ExplorerDownloadSource };

/** Lazy inputs keep one media stream open at a time. A failed entry aborts the
 * entire transfer, without writing a final central directory for a partial ZIP. */
export function streamExplorerArchive(entries: StreamedArchiveEntry[], requestSignal?: AbortSignal) {
  const zip = new ZipFile();
  const output = zip.outputStream as Readable;
  const abort = new AbortController();
  const onRequestAbort = () => {
    abort.abort();
    output.destroy(new Error("DOWNLOAD_ABORTED"));
  };
  output.once("close", () => {
    requestSignal?.removeEventListener("abort", onRequestAbort);
    abort.abort();
  });
  zip.on("error", (error: Error) => {
    abort.abort();
    output.destroy(error);
  });

  for (const entry of entries) {
    if (entry.kind === "folder") {
      zip.addEmptyDirectory(entry.path);
      continue;
    }
    zip.addReadStreamLazy(entry.path, { compress: false }, (callback) => {
      entry.source.open(abort.signal).then(
        (stream) => {
          if (abort.signal.aborted) {
            stream.destroy();
            callback(new Error("DOWNLOAD_ABORTED"), undefined as never);
            return;
          }
          stream.once("error", (error) => zip.emit("error", error));
          callback(null, stream);
        },
        (error: unknown) => callback(error instanceof Error ? error : new Error("DRIVE_DOWNLOAD_FAILED"), undefined as never),
      );
    });
  }
  const stream = asDownloadStream(output);
  if (requestSignal?.aborted) onRequestAbort();
  else requestSignal?.addEventListener("abort", onRequestAbort, { once: true });
  zip.end();
  return stream;
}
