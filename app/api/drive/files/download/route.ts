import { Readable } from "node:stream";
import { NextResponse } from "next/server";
import JSZip from "jszip";
import { getAppSession } from "@/auth";
import prisma from "@/lib/prisma";
import { assertExplorerConfigured } from "@/lib/drive/explorer-folder-guard";
import { filterAccessibleDriveFiles, loadDriveAccessActor, loadDriveAncestorChain } from "@/lib/drive/folder-access";
import { DRIVE_ARCHIVE_MAX_FILES, DRIVE_ARCHIVE_MAX_MIB } from "@/lib/drive/explorer-archive-policy";
import {
  archiveCountError,
  DriveArchiveError,
  planDriveArchive,
  uniqueArchiveName,
} from "@/lib/drive/explorer-archive";
import {
  attachmentDownloadHeaders,
  fetchExplorerFileDownload,
  sanitizeDownloadName,
} from "@/lib/drive/explorer-download";

export const runtime = "nodejs";
export const maxDuration = 120;

const entrySelect = {
  id: true, name: true, parentId: true, mimeType: true,
  driveFileId: true, isFolder: true, size: true,
} as const;
const MAX_BYTES = DRIVE_ARCHIVE_MAX_MIB * 1024 * 1024;
const sizeError = () => new DriveArchiveError(
  `한 번에 ${DRIVE_ARCHIVE_MAX_MIB}MB까지 압축할 수 있습니다. 선택을 나눠 다시 시도해 주세요.`,
  413,
);

async function filterByFolder<T extends { id: string; name: string; parentId: string | null; isFolder: boolean }>(
  actor: NonNullable<Awaited<ReturnType<typeof loadDriveAccessActor>>>,
  entries: T[],
) {
  const groups = new Map<string | null, T[]>();
  for (const entry of entries) {
    const siblings = groups.get(entry.parentId) ?? [];
    siblings.push(entry);
    groups.set(entry.parentId, siblings);
  }
  const visible: T[] = [];
  for (const group of groups.values()) visible.push(...await filterAccessibleDriveFiles(actor, group));
  return visible;
}

export async function POST(req: Request) {
  try {
    const session = await getAppSession();
    if (!session?.user?.id) {
      return NextResponse.json({ error: "로그인이 필요합니다." }, { status: 401 });
    }

    const configured = assertExplorerConfigured();
    if (!configured.ok) {
      return NextResponse.json({ error: configured.error }, { status: configured.status });
    }
    const { explorerRootId } = configured;

    const body = (await req.json().catch(() => null)) as { ids?: unknown } | null;
    if (!Array.isArray(body?.ids) || body.ids.length === 0 || body.ids.some(
      (x) => typeof x !== "string" || x.trim().length === 0 || x.length > 128,
    )) {
      throw new DriveArchiveError("다운로드할 파일이나 폴더를 선택하세요.", 400);
    }
    if (body.ids.length > DRIVE_ARCHIVE_MAX_FILES) throw archiveCountError();
    const ids = [...new Set<string>(body.ids)];
    const actor = await loadDriveAccessActor(session.user.id);
    if (!actor) throw new DriveArchiveError("사용자를 찾을 수 없습니다.", 401);

    const rows = await prisma.driveFile.findMany({
      where: { id: { in: ids }, trashed: false, rootId: explorerRootId, source: "google_drive" },
      select: entrySelect,
    });
    const visible = await filterByFolder(actor, rows);
    if (visible.length !== ids.length) {
      throw new DriveArchiveError("일부 항목을 찾을 수 없거나 접근 권한이 없습니다.", 403);
    }
    const byId = new Map(visible.map((row) => [row.id, row]));
    const selected = ids.map((id) => byId.get(id)!);

    if (selected.length === 1 && !selected[0]!.isFolder) {
      const row = selected[0]!;
      if (!row.driveFileId) throw new DriveArchiveError("다운로드할 파일을 찾을 수 없습니다.", 404);
      const payload = await fetchExplorerFileDownload(row.driveFileId, {
        nameHint: row.name, mimeHint: row.mimeType,
      });
      return new Response(new Uint8Array(payload.buffer), {
        headers: {
          ...attachmentDownloadHeaders(payload.fileName, payload.mimeType),
          "Content-Length": String(payload.buffer.length),
        },
      });
    }

    const folderIds = new Set(selected.filter((row) => row.isFolder).map((row) => row.id));
    // If a search selection includes a folder and its descendant folder, visit the
    // top one only. This keeps the descendant in its original ZIP path even when
    // it appeared first in the selection.
    const chains = new Map<string, Promise<Awaited<ReturnType<typeof loadDriveAncestorChain>>>>();
    const rootSelection = [];
    for (const row of selected) {
      if (row.isFolder && row.parentId && folderIds.size > 1) {
        let chain = chains.get(row.parentId);
        if (!chain) {
          chain = loadDriveAncestorChain(row.parentId);
          chains.set(row.parentId, chain);
        }
        if ((await chain).some((parent) => folderIds.has(parent.id))) continue;
      }
      rootSelection.push(row);
    }
    if (rootSelection.length === 0) {
      throw new DriveArchiveError("폴더 구조를 확인할 수 없습니다. 목록을 새로고침해 주세요.", 409);
    }

    let scanned = 0;
    const plan = await planDriveArchive(rootSelection, async (folder) => {
      const children = await prisma.driveFile.findMany({
        where: { parentId: folder.id, trashed: false, rootId: explorerRootId, source: "google_drive" },
        select: entrySelect,
        orderBy: { id: "asc" },
        take: 1001 - scanned,
      });
      scanned += children.length;
      if (scanned > 1000) {
        throw new DriveArchiveError("폴더 구조가 너무 큽니다. 하위 폴더를 나눠 받아 주세요.", 400);
      }
      return filterAccessibleDriveFiles(actor, children);
    });

    const plannedIds = new Set(plan.map(({ row }) => row.id));
    if (selected.some((row) => !plannedIds.has(row.id))) {
      throw new DriveArchiveError("선택한 폴더의 위치를 확인하지 못했습니다. 목록을 새로고침해 주세요.", 409);
    }

    const files = plan.filter((entry) => !entry.row.isFolder);
    const expectedBytes = files.reduce((sum, entry) => sum + Number(entry.row.size ?? 0), 0);
    if (expectedBytes > MAX_BYTES) throw sizeError();
    let bytes = 0;
    const consumeBytes = (size: number) => {
      bytes += size;
      if (bytes > MAX_BYTES) throw sizeError();
    };

    const zip = new JSZip();
    const names = new Map<string, Set<string>>();
    const usedIn = (path: string) => {
      let set = names.get(path);
      if (!set) names.set(path, set = new Set());
      return set;
    };
    for (const { parentPath, folderPath } of plan) {
      if (!folderPath) continue;
      usedIn(parentPath).add(folderPath.slice(parentPath.length, -1).toLowerCase());
      zip.folder(folderPath);
    }

    for (let i = 0; i < files.length; i += 6) {
      // Avoid returning a seemingly complete ZIP when an upstream download fails.
      const group = await Promise.allSettled(files.slice(i, i + 6).map(async ({ row, parentPath }) => {
        const payload = await fetchExplorerFileDownload(row.driveFileId!, {
          nameHint: row.name, mimeHint: row.mimeType, consumeBytes,
        });
        return { parentPath, payload };
      }));
      if (bytes > MAX_BYTES) throw sizeError();
      for (const result of group) {
        if (result.status === "rejected") {
          if (result.reason instanceof DriveArchiveError) throw result.reason;
          const error = result.reason instanceof Error ? result.reason.message : "";
          if (error === "UNSUPPORTED_GOOGLE_FILE") {
            throw new DriveArchiveError("다운로드를 지원하지 않는 Google 파일 형식이 포함되어 있습니다.", 422);
          }
          throw new DriveArchiveError("일부 파일을 Google 드라이브에서 읽지 못했습니다. 잠시 후 다시 시도하거나 선택을 나눠 받아 주세요.", 502);
        }
        const { parentPath, payload } = result.value;
        zip.file(`${parentPath}${uniqueArchiveName(usedIn(parentPath), payload.fileName)}`, payload.buffer);
      }
    }

    const stamp = new Date().toISOString().slice(0, 10);
    const zipName = selected.length === 1
      ? sanitizeDownloadName(`${plan[0]?.folderPath?.slice(0, -1) ?? "folder"}.zip`)
      : `drive-${stamp}.zip`;
    const stream = Readable.toWeb(zip.generateNodeStream({
      streamFiles: true,
      compression: "STORE",
    }) as Readable) as ReadableStream<Uint8Array>;
    return new Response(stream, {
      headers: {
        ...attachmentDownloadHeaders(zipName, "application/zip"),
        "Cache-Control": "private, no-store",
        "X-Drive-Archive-Files": String(files.length),
      },
    });
  } catch (e) {
    if (e instanceof DriveArchiveError) {
      return NextResponse.json({ error: e.message }, { status: e.status });
    }
    if (e instanceof Error && e.message === "UNSUPPORTED_GOOGLE_FILE") {
      return NextResponse.json({ error: "다운로드를 지원하지 않는 Google 파일 형식입니다." }, { status: 422 });
    }
    console.error("[drive/files/download]", e);
    return NextResponse.json({ error: "다운로드에 실패했습니다." }, { status: 500 });
  }
}
