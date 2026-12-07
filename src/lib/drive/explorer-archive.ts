import { DRIVE_ARCHIVE_MAX_FILES } from "./explorer-archive-policy";

type DriveEntry = {
  id: string;
  name: string;
  isFolder: boolean;
  driveFileId: string | null;
};

export class DriveArchiveError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

export const archiveCountError = () => new DriveArchiveError(
  `폴더 안의 파일을 포함해 한 번에 ${DRIVE_ARCHIVE_MAX_FILES}개까지 받을 수 있습니다. 선택을 나눠 다시 시도해 주세요.`,
  400,
);

export function safeArchiveSegment(input: string): string {
  let name = input.normalize("NFC")
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f-\u009f<>:"/\\|?*]/g, "_")
    .replace(/[\u202a-\u202e\u2066-\u2069]/g, "")
    .trim();
  const characters = Array.from(name);
  let length = 0;
  let limit = 0;
  while (limit < characters.length && limit < 180) {
    length += Buffer.byteLength(characters[limit]!, "utf8");
    if (length > 224) break;
    limit += 1;
  }
  name = characters.slice(0, limit).join("").replace(/[. ]+$/, "");
  if (!name || name === "." || name === "..") return "이름 없음";
  if (/^(CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])(?:\.|$)/i.test(name)) return `_${name}`;
  return name;
}

export function uniqueArchiveName(
  used: Set<string>,
  input: string,
  isFolder = false,
): string {
  const name = safeArchiveSegment(input);
  const dot = isFolder ? -1 : name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : "";
  let next = name;
  for (let i = 2; used.has(next.toLowerCase()); i++) next = `${stem} (${i})${ext}`;
  used.add(next.toLowerCase());
  return next;
}

export type DriveArchiveEntry<T> = { row: T; parentPath: string; folderPath?: string };

/** Only traverse children returned by the same ACL filter as the CRM explorer. */
export async function planDriveArchive<T extends DriveEntry>(
  selected: T[],
  visibleChildren: (folder: T) => Promise<T[]>,
): Promise<DriveArchiveEntry<T>[]> {
  const result: DriveArchiveEntry<T>[] = [];
  const visited = new Set<string>();
  const names = new Map<string, Set<string>>();
  let fileCount = 0;

  const visit = async (row: T, parentPath: string, depth: number) => {
    if (depth > 24 || result.length >= 1000) {
      throw new DriveArchiveError("폴더 구조가 너무 큽니다. 하위 폴더를 나눠 받아 주세요.", 400);
    }
    if (visited.has(row.id)) return;
    visited.add(row.id);
    if (!row.isFolder) {
      if (++fileCount > DRIVE_ARCHIVE_MAX_FILES) throw archiveCountError();
      if (!row.driveFileId) {
        throw new DriveArchiveError("다운로드할 수 없는 파일이 있습니다. 해당 폴더를 새로고침해 주세요.", 409);
      }
      result.push({ row, parentPath });
      return;
    }
    const used = names.get(parentPath) ?? new Set<string>();
    names.set(parentPath, used);
    const folderPath = `${parentPath}${uniqueArchiveName(used, row.name, true)}/`;
    result.push({ row, parentPath, folderPath });
    for (const child of await visibleChildren(row)) await visit(child, folderPath, depth + 1);
  };

  // Traverse selected folders before individually selected descendants, preserving their structure.
  for (const root of selected.filter((r) => r.isFolder)) await visit(root, "", 0);
  for (const row of selected.filter((r) => !r.isFolder)) await visit(row, "", 0);
  return result;
}
