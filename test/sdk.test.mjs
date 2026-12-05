import assert from "node:assert/strict";
import test from "node:test";
import {
  AetherError, Decimal, Filter, files, MockKernel, call, db, extismEntrypoint,
  installExtismCommandHost, parallel, planChunks, runHandler,
} from "../dist/index.js";

test("database builders send the Rust SDK request shape", async () => {
  const kernel = new MockKernel().reply("db::find", payload => ({ ok: true, data: [{ id: "message:1" }], seen: payload }));
  const uninstall = kernel.install();
  try {
    const rows = await db.find("message")
      .matching(Filter.eq("channel", "general").and(Filter.gte("priority", 2)))
      .orderBy("-date_created").limit(20).offset(5).expand("replies").all();
    assert.deepEqual(rows, [{ id: "message:1" }]);
    assert.deepEqual(kernel.calls()[0], ["db::find", {
      model: "message",
      filter: { and: [{ channel: { eq: "general" } }, { priority: { gte: 2 } }] },
      order: "-date_created", limit: 20, offset: 5, expand: ["replies"],
    }]);
  } finally { uninstall(); }
});

test("transport retries only database write conflicts", async () => {
  let attempts = 0;
  const kernel = new MockKernel().reply("db::increment", () => {
    attempts++;
    return attempts < 3
      ? { error: "Transaction conflict: this transaction can be retried", kind: "db" }
      : { ok: true, data: { next: 4 } };
  });
  const uninstall = kernel.install();
  try {
    assert.equal((await call("db::increment", { model: "counter" })).data.next, 4);
    assert.equal(attempts, 3);
  } finally { uninstall(); }
});

test("Extism host pointers adapt to the kernel command protocol", async () => {
  const memory = new Map(); let nextOffset = 1;
  const api = {
    fromString(value) { const offset = nextOffset++; memory.set(offset, value); return { offset }; },
    find(offset) { return { readString: () => memory.get(offset) }; },
  };
  const uninstall = installExtismCommandHost(offset => {
    const request = JSON.parse(memory.get(offset));
    const responseOffset = nextOffset++;
    memory.set(responseOffset, JSON.stringify({ ok: true, data: { command: request.command, payload: request.payload } }));
    return responseOffset;
  }, api);
  try {
    assert.deepEqual(await call("custom::command", { id: "x" }), {
      ok: true, data: { command: "custom::command", payload: { id: "x" } },
    });
  } finally { uninstall(); }
});

test("Extism entrypoints read input and write serialized output", async () => {
  let output;
  const entry = extismEntrypoint(async input => ({ greeting: `hello ${input.name}` }), {
    inputString: () => '{"name":"Ada"}', outputString: value => { output = value; },
  });
  await entry();
  assert.equal(output, '{"greeting":"hello Ada"}');
  assert.equal(await runHandler(x => x, "null"), "null");
});

test("decimal operations retain exact values and round half away from zero", () => {
  const total = Decimal.parse("12.34").times(Decimal.parse("1.5"), 2);
  assert.equal(total.toString(), "18.51");
  assert.equal(Decimal.parse("-1.25").roundTo(1).toString(), "-1.3");
  assert.equal(Decimal.parse("1.24").roundToHalf().toString(), "1.00");
  assert.throws(() => Decimal.parse("1.2345678910"), AetherError);
  const largest = Decimal.fromUnits((1n << 63n) - 1n, 0);
  assert.throws(() => largest.checkedAdd(Decimal.whole(1)), AetherError);
  assert.equal(largest.add(Decimal.whole(1)).toString(), largest.toString());
});

test("chunk planning respects both count and serialized size", () => {
  assert.deepEqual(planChunks([1, 2, 3, 4, 5], 2, 100), [2, 4, 5]);
  assert.throws(() => planChunks(["a very long item"], 10, 5), AetherError);
});

test("fan-out falls back to individual scheduler enqueue commands", async () => {
  const kernel = new MockKernel()
    .reply("scheduler::enqueue", (_payload) => ({ ok: true, data: { id: "job-1", created: true } }));
  const uninstall = kernel.install();
  try {
    const result = await parallel.fanOut("process_chunk").group("batch-1").chunkSize(2).send(["a", "b", "c"]);
    assert.equal(result.jobs.length, 2);
    const jobs = kernel.calls().filter(([command]) => command === "scheduler::enqueue");
    assert.equal(jobs.length, 2);
    assert.deepEqual(jobs[0][1].payload.items, ["a", "b"]);
    assert.equal(jobs[1][1].unique_key, "batch-1:1");
  } finally { uninstall(); }
});

test("kernel failures map to the Rust error kinds and file helpers read a change", async () => {
  for (const [kind, expected] of [["capability", "capability"], ["db", "db"], ["other", "kernel"]]) {
    const uninstall = new MockKernel().fail("x::y", kind, "why").install();
    try { await assert.rejects(call("x::y"), e => e instanceof AetherError && e.kind === expected); } finally { uninstall(); }
  }
  assert.equal(files.fileName({ path: "inbox/a.csv" }), "a.csv");
  assert.equal(files.isDeleted({ event: "deleted" }), true);
});
