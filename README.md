# raftreplay

[![CI](https://github.com/tiyaagarwal/raftreplay/actions/workflows/ci.yml/badge.svg)](https://github.com/tiyaagarwal/raftreplay/actions/workflows/ci.yml)

[Raft](https://raft.github.io/raft.pdf) in TypeScript, with a simulator that breaks it on purpose.

**[Live demo](https://tiyaagarwal.github.io/raftreplay/)**: crash nodes, cut the leader off, and turn on unsafe reads to see a stale answer.

Every run comes from one seed. The simulator controls time, the network and timers, so a failing run can be replayed exactly with `--seed N --trace`.

## What is in it

- Elections, log replication and the commit rule
- Snapshots, one-at-a-time membership changes, PreVote, CheckQuorum and leadership transfer
- Exactly-once client requests and ReadIndex reads
- A safety checker that runs during each simulation, and a linearizability checker that looks at what clients saw

## Results

`npm run fuzz -- --seeds 10000` passed all 10,000 seeds (44.5s on an Apple Silicon Mac, Node 24).

To check that the tests can catch mistakes, there are switches that put bugs back in. `--unsafe` brings back the commit bug from figure 8 of the paper (seed 2425 hits it), and `--unsafe-reads` allows stale reads.

How it works, the bugs found along the way and the benchmarks are in [docs/DESIGN.md](docs/DESIGN.md).

This has only run on the simulated network, not on real sockets or disks.

## Usage

Requires Node.js 22.18 or newer.

```bash
npm install          # dev dependencies only: typescript, @types/node
npm test             # 139 unit, integration, property and chaos tests
npm run typecheck
npm run demo:build                           # build the browser demo into dist/
npm run fuzz -- --seeds 5000 --from 1          # broad search
npm run fuzz -- --seed 2425 --unsafe --trace     # replay one run with an event trace
npm run fuzz -- --snapshot-threshold 5           # compact aggressively
npm run fuzz -- --pre-vote --check-quorum --transfers
npm run fuzz -- --membership                     # add and remove servers while faults are injected
npm run fuzz -- --batch-delay 10                 # leaders batch proposals
npm run bench                                    # latency, throughput and burst tables
node examples/membership.ts                      # grow a cluster, then remove its leader
node examples/partition.ts                       # a stale leader's reads and writes
npm run coverage                                 # tests with the coverage thresholds CI enforces
npm run fuzz -- --readers 6 --unsafe-reads     # reads without the leadership check
npm run fuzz -- --clients 8 --no-sessions      # show what retries do without sessions
npm run fuzz -- --size 7 --ticks 50000         # bigger cluster, longer runs
```

Using the cluster directly:

```ts
import { Cluster } from "./src/cluster.ts";

const c = new Cluster({ size: 5, seed: 42, network: { dropRate: 0.1 } });
c.runUntil(() => c.leader() !== null, 5_000);
c.propose({ kind: "set", key: "x", value: "1", id: "req-1" });
c.runFor(500);
c.leader()?.read((result) => {
  if (result.ok) console.log(c.leader()?.kv.get("x")); // "1"
});
c.runFor(500); // the read is answered once a heartbeat round completes
c.partition([1, 2], [3, 4, 5]);
c.runFor(2_000);
c.heal();

// Membership: a new server joins, and the old leader leaves
const id = c.spawn();
c.leader()?.addServer(id);
c.runFor(500);
c.leader()?.removeServer(c.leader()?.id as number);
```

## Limitations

- Followers don't serve reads.
- A joining server is counted in the quorum as soon as its entry is appended, before it has caught up. A cluster that adds several servers in a row can therefore stall until they do. Learners (non-voting catch-up) would fix it; they are in the stretch list in [PLAN.md](PLAN.md).
- A removed server is not told about its removal. It is harmless (the others ignore it) but keeps campaigning until someone stops it.
- No pipelining: entries are resent until acknowledged, see the [benchmarks](docs/DESIGN.md#benchmarks).
- A snapshot travels in a single message. A real transport would send it in chunks.
- The simulated persistent state is updated atomically. A real implementation has to order the snapshot and log writes on disk so that a crash between them is recoverable.
- Checking linearizability is NP-complete. It's fast on the register histories the chaos runs produce, but on adversarial histories the checker gives up after a million search states per key and says so.
- Sessions are never expired, so the session table grows with the number of distinct clients.

## License

MIT
