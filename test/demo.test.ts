import assert from "node:assert/strict";
import { test } from "node:test";
import { Demo, SIZE } from "../demo/controller.ts";

function elected(unsafeReads = false): Demo {
  const demo = new Demo(7, unsafeReads);
  demo.advance(2_000);
  assert.notEqual(demo.leaderId(), null);
  return demo;
}

test("demo: a write is applied by every node", () => {
  const demo = elected();
  demo.write();
  demo.advance(500);
  assert.equal(demo.committedValue(), "v1");
  assert.deepEqual(demo.nodes().map((n) => n.value), Array(SIZE).fill("v1"));
});

test("demo: crashing the leader elects another, and it can be restarted", () => {
  const demo = elected();
  const old = demo.leaderId() as number;
  demo.toggle(old);
  demo.advance(2_000);
  assert.notEqual(demo.leaderId(), old);
  assert.equal(demo.nodes()[old - 1]?.role, "down");
  demo.toggle(old);
  demo.advance(500);
  assert.equal(demo.nodes()[old - 1]?.up, true);
});

test("demo: with no leader, writes, reads and partitions are refused", () => {
  const demo = new Demo(7);
  demo.write();
  demo.read();
  demo.isolateLeader();
  assert.equal(demo.partitioned, false);
  assert.equal(demo.events.length, 3);
  const log = demo.events.join("\n");
  for (const refusal of [/write refused/, /read refused/, /cannot partition/]) assert.match(log, refusal);
});

function partitionedRead(unsafeReads: boolean): { demo: Demo; old: number } {
  const demo = elected(unsafeReads);
  demo.write();
  demo.advance(500);
  const old = demo.leaderId() as number;
  demo.isolateLeader();
  demo.advance(3_000);
  assert.notEqual(demo.leaderId(), old);
  demo.write();
  demo.advance(500);
  demo.read();
  demo.advance(500);
  return { demo, old };
}

test("demo: a cut-off leader cannot answer a read", () => {
  const { demo, old } = partitionedRead(false);
  const log = demo.events.join("\n");
  assert.doesNotMatch(log, new RegExp(`from n${old} answered`));
  assert.doesNotMatch(log, /STALE/);
  demo.heal();
  demo.advance(1_000);
  assert.equal(demo.partitioned, false);
  assert.equal(new Set(demo.nodes().map((n) => n.value)).size, 1);
  assert.equal(demo.failure, null);
});

test("demo: with unsafe reads the cut-off leader returns a stale value", () => {
  const { demo, old } = partitionedRead(true);
  assert.match(demo.events.join("\n"), new RegExp(`from n${old} answered v1 \\(STALE`));
});
