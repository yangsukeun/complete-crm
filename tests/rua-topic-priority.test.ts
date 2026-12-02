import assert from "node:assert/strict";
import { test } from "vitest";
import { RuaWorkStore, durableRuaCommand, isReservedRuaTopicPriorityRaw, OWNER, DIRECTOR, WorkError } from "../src/lib/rua-work";
import { PostgresRuaWorkStore } from "../src/lib/rua-work-postgres";
import { buildTimeline } from "../src/lib/rua-timeline";

const checkpoint = (key: string) => ({ action: "checkpoint", key: "checkpoint-" + key, source: "human",
  checkpoint: { topic: key, stage: "진행 내용", summary: key, evidence: "대화에서 확인", sources: [] } });
const priority = (key = "first", value = "urgent", expectedRevision: number | null = null) =>
  ({ action: "topicPriority", key: "priority-" + key + value, source: "human", topicPriority: { key, priority: value, expectedRevision } });
const complete = (completed: boolean, expectedRevision: number | null = null) =>
  ({ action: "topicStatus", key: "complete-" + completed, source: "human", topicStatus: { key: "first", completed, expectedRevision } });
const status = (code: number) => (e: unknown) => e instanceof WorkError && e.status === code;

test("older urgent project rises above newer default; completion stays separate and reopen retains priority", () => {
  let index = 0;
  const store = new RuaWorkStore(() => new Date(++index * 1000).toISOString());
  store.execute(OWNER, checkpoint("first"));
  store.execute(OWNER, checkpoint("second"));
  const projects = () => buildTimeline(store.readDiary(OWNER));
  assert.deepEqual(projects().map(p => p.key), ["second", "first"]);
  store.execute(OWNER, priority());
  assert.deepEqual(projects().map(p => p.key), ["first", "second"]);
  assert.equal(projects()[0].entries.length, 1);
  store.execute(OWNER, complete(true));
  assert.deepEqual(projects().map(p => p.key), ["second", "first"]);
  assert.throws(() => store.execute(OWNER, priority("first", "high", projects()[1].priority!.revision)), status(409));
  store.execute(OWNER, complete(false, projects()[1].status!.revision));
  assert.equal(projects()[0].priority?.priority, "urgent");
  store.execute(OWNER, priority("first", "normal", projects()[0].priority!.revision));
  assert.deepEqual(projects().map(p => p.key), ["second", "first"]);
  assert.equal(store.readDiary(OWNER).notes.length, 2);
});

test("only the owner, allowed values, existing topics and current revisions", () => {
  const store = new RuaWorkStore();
  store.execute(OWNER, checkpoint("first"));
  assert.throws(() => store.execute(DIRECTOR, priority()), status(404));
  assert.throws(() => store.execute(OWNER, { ...priority(), source: "ai" }), status(400));
  assert.throws(() => store.execute(OWNER, priority("first", "invalid")), status(400));
  assert.throws(() => store.execute(OWNER, priority("nonexistent")), status(404));
  store.execute(OWNER, priority());
  assert.throws(() => store.execute(OWNER, priority("first", "high")), status(409));
});

test("Postgres journal adapter replays priority from the existing table without adding a diary entry or a duplicate", async () => {
  const rows: { actor: string; body: string; at: string }[] = [];
  const tx = {
    $queryRaw: async (strings: TemplateStringsArray) => strings[0].includes("advisory_xact_lock") ? [] : rows,
    $executeRaw: async (_: TemplateStringsArray, actor: string, _key: string, body: string, at: string) => { rows.push({ actor, body, at }); return 1; },
  };
  const db = { $transaction: async (fn: (transaction: typeof tx) => unknown) => fn(tx) };
  const connect = () => new PostgresRuaWorkStore(db as never);
  await connect().execute(OWNER, checkpoint("first"));
  const encoded = durableRuaCommand(priority()) as { raw: string };
  assert.ok(isReservedRuaTopicPriorityRaw(encoded.raw));
  assert.deepEqual(await connect().execute(OWNER, priority()), await connect().execute(OWNER, priority()));
  assert.equal(rows.length, 2);
  const view = await connect().readDiary(OWNER);
  assert.equal(view.notes.length, 1);
  assert.equal(view.topicPriorities?.[0].priority, "urgent");
});
