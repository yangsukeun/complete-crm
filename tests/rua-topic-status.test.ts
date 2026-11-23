import assert from "node:assert/strict";
import { test } from "vitest";
import { RuaWorkStore, durableRuaCommand, isReservedRuaTopicStatusRaw, OWNER, DIRECTOR, WorkError } from "../src/lib/rua-work";
import { buildTimeline } from "../src/lib/rua-timeline";
const active={action:"checkpoint",key:"init-topic-1",source:"human",checkpoint:{topic:"물한골",stage:"진행 내용",summary:"이전 완료라는 문구",evidence:"대화에서 확인",sources:[]}};
const close={action:"topicStatus",key:"close-topic-1",source:"human",topicStatus:{key:"물한골",completed:true,expectedRevision:null}};
const time="2026-11-23T00:00:00.000Z";
const make = () => new RuaWorkStore(() => time);
const status = (e: unknown, code: number) => e instanceof WorkError && e.status === code;
test("durable human close/reopen, exact topic, no text inference, no history mutation", () => {
  const store=make();
  const first=store.execute(OWNER,durableRuaCommand(active));
  store.execute(OWNER,{...active,key:"other-topic-1",checkpoint:{...active.checkpoint,topic:"물한골 SEO"}});
  assert.equal(buildTimeline(store.readDiary(OWNER)).find(x=>x.title==="물한골")!.status,undefined);
  const durable = durableRuaCommand(close) as {raw:string};
  assert.ok(isReservedRuaTopicStatusRaw(durable.raw));
  assert.deepEqual(store.execute(OWNER,durable),store.execute(OWNER,durable));
  assert.equal(store.audit(OWNER).filter(x=>x.action==="topicStatus").length,1);
  const projects=buildTimeline(store.readDiary(OWNER));
  const closed=projects.find(x=>x.title==="물한골")!;
  assert.equal(closed.status?.completed,true);
  assert.deepEqual(closed.entries[0].note,first);
  assert.equal(projects.find(x=>x.title==="물한골 SEO")?.status,undefined);
  const reopen={...close,key:"reopen-topic",topicStatus:{...close.topicStatus,completed:false,expectedRevision:closed.status!.revision}};
  store.execute(OWNER,durableRuaCommand(reopen));
  assert.equal(buildTimeline(store.readDiary(OWNER)).find(x=>x.title==="물한골")?.status?.completed,false);
  assert.throws(()=>store.execute(OWNER,{...close,key:"stale-close-2"}),e=>status(e,409));
  assert.equal(store.readDiary(OWNER).notes.length,2);
});
test("must be exact owner, human source, existing project and explicit state",()=>{
  const store=make();store.execute(OWNER,active);
  assert.throws(()=>store.execute(null,close),e=>status(e,401));
  assert.throws(()=>store.execute(DIRECTOR,close),e=>status(e,404));
  assert.throws(()=>store.execute(OWNER,{...close,source:"ai"}),e=>status(e,400));
  assert.throws(()=>store.execute(OWNER,{...close,topicStatus:{...close.topicStatus,key:"물한"}}),e=>status(e,404));
  assert.throws(()=>store.execute(OWNER,{...close,topicStatus:{...close.topicStatus,completed:false}}),e=>status(e,409));
  assert.equal(store.readDiary(OWNER).notes.length,1);
});
test("Postgres journal adapter replays persisted state with no duplicate row", async()=>{
  const { PostgresRuaWorkStore } = await import("../src/lib/rua-work-postgres");
  const rows: {actor:string;body:string;at:string}[] = [];
  const tx={
    $queryRaw: async (strings:TemplateStringsArray) => strings[0].includes("advisory_xact_lock") ? [] : rows,
    $executeRaw: async (_:TemplateStringsArray,actor:string,_requestKey:string,body:string,at:string) => {rows.push({actor,body,at}); return 1;},
  };
  const db={$transaction:async (fn:(transaction:typeof tx)=>unknown)=>fn(tx)};
  const connect=()=>new PostgresRuaWorkStore(db as never);
  await connect().execute(OWNER,active);
  await connect().execute(OWNER,close);
  await connect().execute(OWNER,close);
  assert.equal(rows.length,2);
  assert.equal(JSON.parse(rows[1].body).action,"diary");
  assert.equal((await connect().readDiary(OWNER)).topicStatuses?.[0]?.completed,true);
  assert.equal((await connect().readDiary(OWNER)).notes.length,1);
  await assert.rejects(()=>connect().readDiary(DIRECTOR),error=>status(error,404));
});
