import { Readable } from "node:stream";
import JSZip from "jszip";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mock = vi.hoisted(() => ({
  session: vi.fn(), findMany: vi.fn(), findUnique: vi.fn(), user: vi.fn(),
  fetchDownload: vi.fn(),
}));

vi.mock("@/auth", () => ({ getAppSession: mock.session }));
vi.mock("@/lib/prisma", () => ({
  default: { driveFile: { findMany: mock.findMany, findUnique: mock.findUnique }, user: { findUnique: mock.user } },
}));
vi.mock("@/lib/drive/explorer-folder-guard", () => ({
  assertExplorerConfigured: () => ({ ok: true, explorerRootId: "root" }),
}));
vi.mock("@/lib/drive/explorer-download", async (original) => ({
  ...await original<typeof import("@/lib/drive/explorer-download")>(),
  prepareExplorerDownload: mock.fetchDownload,
}));

import { POST } from "../app/api/drive/files/download/route";
import { safeArchiveSegment, uniqueArchiveName } from "@/lib/drive/explorer-archive";

type Row = ReturnType<typeof row>;
function row(id: string, name = id, parentId: string | null = null, isFolder = false, rootId = "root", trashed = false) {
  return {
    id, name, parentId, isFolder, rootId, trashed,
    source: "google_drive", driveFileId: isFolder ? null : id, mimeType: "application/octet-stream", size: null as bigint | null,
  };
}

let fixture: Row[];
const download = (ids: unknown) => POST(new Request("https://crm.example/api/drive/files/download", {
  method: "POST", body: JSON.stringify({ ids }),
}));

beforeEach(() => {
  vi.resetAllMocks();
  fixture = [];
  mock.session.mockResolvedValue({ user: { id: "owner" } });
  mock.user.mockResolvedValue({ id: "owner", role: "ADMIN", department: "경영지원" });
  mock.findMany.mockImplementation(async ({ where, take }: {
    where: { id?: { in: string[] }; parentId?: string; rootId: string; trashed: boolean; source: string }; take?: number;
  }) => fixture.filter((f) =>
    f.rootId === where.rootId && f.trashed === where.trashed && f.source === where.source
    && (where.id ? where.id.in.includes(f.id) : where.parentId === f.parentId),
  ).slice(0, take));
  mock.findUnique.mockImplementation(async ({ where }: { where: { id: string } }) =>
    fixture.find((f) => f.id === where.id),
  );
  mock.fetchDownload.mockImplementation(async (id, hints) => ({
    fileName: hints.nameHint,
    mimeType: "application/octet-stream",
    open: async () => Readable.from([Buffer.from(id)]),
  }));
});

describe("Google Drive 자료함 다운로드", () => {
  it("returns an ordinary download for a single file", async () => {
    fixture = [row("f", "서류.txt")];
    const res = await download(["f"]);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-disposition")).toContain(encodeURIComponent("서류.txt"));
    expect(await res.text()).toBe("f");
  });

  it("downloads exactly 100 files with independently readable contents", async () => {
    fixture = Array.from({ length: 100 }, (_, i) => row(String(i), `서류-${i}.txt`));
    const res = await download(fixture.map(({ id }) => id));
    expect(res.status).toBe(200);
    expect(res.headers.get("X-Drive-Archive-Files")).toBe("100");
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    const zip = await JSZip.loadAsync(await res.arrayBuffer(), { checkCRC32: true });
    expect(Object.keys(zip.files)).toHaveLength(100);
    expect(await zip.file("서류-99.txt")?.async("string")).toBe("99");
  });

  it("retains folder hierarchy including empty folders, and omits deleted or other-root rows", async () => {
    fixture = [
      row("f", "업무자료", null, true), row("s", "하위", "f", true),
      row("empty", "빈 폴더", "f", true), row("x", "원본.txt", "s"),
      row("foreign", "다른자료", "f", false, "other"), row("trash", "삭제자료", "f", false, "root", true),
    ];
    const res = await download(["f"]);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-disposition")).toContain(encodeURIComponent("업무자료.zip"));
    const zip = await JSZip.loadAsync(await res.arrayBuffer());
    expect(Object.keys(zip.files).sort()).toEqual(["업무자료/", "업무자료/빈 폴더/", "업무자료/하위/", "업무자료/하위/원본.txt"].sort());
    expect(mock.fetchDownload.mock.calls.map(([id]) => id)).toEqual(["x"]);
  });

  it("preserves nested paths when the descendant folder is selected before its ancestor", async () => {
    fixture = [
      row("p", "상위", null, true), row("s", "중간", "p", true), row("d", "하위", "s", true),
      row("x", "안쪽.txt", "d"), row("r", "밖.txt"),
    ];
    const res = await download(["d", "x", "p", "r"]);
    expect(res.status).toBe(200);
    const zip = await JSZip.loadAsync(await res.arrayBuffer());
    expect(Object.keys(zip.files).sort()).toEqual(
      ["상위/", "상위/중간/", "상위/중간/하위/", "상위/중간/하위/안쪽.txt", "밖.txt"].sort(),
    );
    expect(mock.fetchDownload.mock.calls.map(([id]) => id)).toEqual(["x", "r"]);
  });

  it("only packages visible department folders and denies explicitly selected inaccessible files", async () => {
    mock.user.mockResolvedValue({ id: "member", role: "EMPLOYEE", department: "물류" });
    fixture = [
      row("dep", "03_부서별", null, true), row("log", "물류", "dep", true),
      row("mkt", "마케팅", "dep", true), row("visible", "허용.txt", "log"), row("secret", "숨김.txt", "mkt"),
    ];
    const res = await download(["dep"]);
    expect(res.status).toBe(200);
    const zip = await JSZip.loadAsync(await res.arrayBuffer());
    expect(Object.keys(zip.files)).not.toContain("03_부서별/마케팅/");
    expect(await zip.file("03_부서별/물류/허용.txt")?.async("string")).toBe("visible");
    expect(mock.fetchDownload.mock.calls.map(([id]) => id)).toEqual(["visible"]);
    expect((await download(["visible", "secret"])).status).toBe(403);
    expect(mock.fetchDownload).toHaveBeenCalledTimes(1);
  });

  it("rejects 101 selected or nested files before fetching any bytes", async () => {
    fixture = [row("folder", "업무", null, true), ...Array.from({ length: 101 }, (_, i) => row(String(i), `파일 ${i}`, "folder"))];
    for (const ids of [fixture.slice(1).map(({ id }) => id), ["folder"]]) {
      const res = await download(ids);
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: expect.stringContaining("100개") });
    }
    expect(mock.fetchDownload).not.toHaveBeenCalled();
  });

  it("rejects missing access and out-of-root selections before processing", async () => {
    fixture = [row("x", "외부", null, false, "other")];
    expect((await download(["x"])).status).toBe(403);
    mock.session.mockResolvedValueOnce(null);
    expect((await download(["x"])).status).toBe(401);
    expect(mock.fetchDownload).not.toHaveBeenCalled();
  });

  it("preserves same-name files safely and includes a single copy of a selected descendant", async () => {
    fixture = [
      row("f", "빈 ..", null, true), row("a", "청구.txt", "f"),
      row("b", "청구.TXT", "f"), row("c", "청구 (2).TXT", "f"),
    ];
    const res = await download(["f", "a"]);
    const zip = await JSZip.loadAsync(await res.arrayBuffer());
    expect(res.headers.get("X-Drive-Archive-Files")).toBe("3");
    expect(Object.keys(zip.files)).toHaveLength(4);
    expect(await zip.file("빈/청구.txt")?.async("string")).toBe("a");
    expect(await zip.file("빈/청구 (2).TXT")?.async("string")).toBe("b");
    expect(await zip.file("빈/청구 (2) (2).TXT")?.async("string")).toBe("c");
    expect(safeArchiveSegment("../비공개.txt")).not.toContain("/");
    expect(safeArchiveSegment("CON.txt")).toBe("_CON.txt");
    const names = new Set<string>();
    expect(uniqueArchiveName(names, "같은이름", true)).toBe("같은이름");
    expect(uniqueArchiveName(names, "같은이름", true)).toBe("같은이름 (2)");
  });

  it("streams a ZIP over the old 100 MB limit without aggregating response bytes", async () => {
    fixture = [row("a"), row("b")];
    fixture[0]!.size = BigInt(200 * 1024 * 1024);
    const chunk = Buffer.alloc(1024 * 1024, 2);
    let largest = 0, byteCount = 0;
    mock.fetchDownload.mockImplementation(async (_, hints) => ({
      fileName: hints.nameHint, mimeType: "application/octet-stream",
      open: async () => Readable.from((async function* () {
        for (let i = 0; i < 52; i++) yield chunk;
      })()),
    }));
    const res = await download(["a", "b"]);
    expect(res.headers.has("content-length")).toBe(false);
    const reader = res.body!.getReader();
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      largest = Math.max(largest, value.byteLength);
      byteCount += value.byteLength;
    }
    expect(byteCount).toBeGreaterThan(104 * 1024 * 1024);
    expect(largest).toBeLessThanOrEqual(1024 * 1024);
  });
  it("streams a single file over 100 MiB byte-for-byte", async () => {
    fixture = [row("a", "검증.bin")];
    const chunk = Buffer.alloc(1024 * 1024, 0xab);
    mock.fetchDownload.mockImplementationOnce(async () => ({
      fileName: "검증.bin", mimeType: "application/octet-stream",
      open: async () => Readable.from((async function* () {
        for (let i = 0; i < 102; i++) yield chunk;
      })()),
    }));
    const res = await download(["a"]);
    expect(res.headers.get("X-Drive-Archive-Files")).toBeNull();
    expect(res.headers.get("content-disposition")).toContain(encodeURIComponent("검증.bin"));
    const reader = res.body!.getReader();
    let bytes = 0;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      expect(value[0]).toBe(0xab);
      expect(value[value.length - 1]).toBe(0xab);
      bytes += value.byteLength;
    }
    expect(bytes).toBe(102 * 1024 * 1024);
  });
  it("accepts a browser-native form without weakening the session or origin check", async () => {
    fixture = [row("a")];
    const request = (site: string) => new Request("https://crm.example/api/drive/files/download", {
      method: "POST", body: new URLSearchParams([["id", "a"]]), headers: { "Sec-Fetch-Site": site },
    });
    expect(await (await POST(request("same-origin"))).text()).toBe("a");
    expect((await POST(request("cross-site"))).status).toBe(403);
    mock.session.mockResolvedValueOnce(null);
    expect((await POST(request("same-origin"))).status).toBe(401);
  });
  it("aborts instead of completing a ZIP if an upstream media stream breaks", async () => {
    fixture = [row("a"), row("b")];
    mock.fetchDownload.mockImplementationOnce(async () => ({
      fileName: "a", mimeType: "application/octet-stream",
      open: async () => Readable.from((async function* () {
        yield Buffer.from("piece");
        throw new Error("truncated upstream");
      })()),
    }));
    const res = await download(["a", "b"]);
    await expect(res.arrayBuffer()).rejects.toThrow("truncated upstream");
  });

  it("returns an error instead of a partial ZIP when one source fails", async () => {
    fixture = [row("a"), row("b")];
    mock.fetchDownload.mockRejectedValueOnce(new Error("GOOGLE_ERROR"));
    const res = await download(["a", "b"]);
    expect(res.status).toBe(502);
    expect(res.headers.has("content-disposition")).toBe(false);
  });
});
