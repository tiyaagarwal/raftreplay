# Design, testing and benchmarks

## What it does

**Raft** ([`src/raft.ts`](../src/raft.ts))
- Leader election with randomised timeouts and the log up-to-date check on votes
- Log replication with the consistency check, conflict truncation, and fast backtracking (a follower reports where the conflicting term starts, so the leader skips the whole term in one round trip)
- The commit rule from section 5.4.2: a leader only counts replicas of entries from its *current* term. It appends a no-op on election so that entries left over from earlier terms still commit.
- Crash recovery: `currentTerm`, `votedFor` and the log are persistent, and everything else is rebuilt
- A key-value state machine ([`src/kv.ts`](../src/kv.ts)) applied strictly in log order

**Exactly-once client requests** ([`src/kv.ts`](../src/kv.ts)). A client that times out can't tell a lost write from a slow one, so it retries, and both copies can end up committed. Each request carries a client id and a sequence number. The state machine remembers the highest number it has applied per client and skips anything at or below it (section 6.3 of the Raft thesis). The session table is replicated state, so every replica, including any future leader, skips the same duplicates. The chaos clients use `append`, not `set`, because a double-applied append changes the stored value and a double-applied set doesn't.

**Linearizable reads** ([`src/raft.ts`](../src/raft.ts)). Reading the leader's local state isn't safe: a leader cut off by a partition doesn't know it has been replaced, and will happily return old data. `read()` implements ReadIndex (section 6.4 of the Raft thesis). The leader waits until it has committed an entry of its own term, starts a heartbeat round, and answers only after a majority has echoed that round (or a later one). Nothing is written to the log. Rounds are numbered, so a delayed or duplicated reply to an older heartbeat can't confirm a newer read. Only one round is outstanding at a time: reads that arrive during it share the next one, so a burst of 100 reads costs two rounds rather than 100.

**Log compaction and snapshots** ([`src/log.ts`](../src/log.ts)). Once `snapshotThreshold` applied entries pile up, a node stores a snapshot of its state machine and drops those entries; a follower that needs them gets the snapshot in an `InstallSnapshot` RPC (section 7 of the paper). Three details matter:
- The snapshot includes the session table. Without it, a replica rebuilt from a snapshot would apply a retried request a second time.
- A snapshot that is older than what the follower has committed is acknowledged but not loaded, so a delayed message can't rewind the state machine.
- Only one snapshot is in flight per follower. Resending it with every heartbeat was safe but wasteful: limiting it cut deliveries in a 2,000-seed run at threshold 1 from 196,558 to 68,459.

Every snapshot that is taken, received or reloaded is compared with an independent replay of the committed entries. `--unsafe-snapshots` leaves the sessions out, and that check reports it:

```
$ node bin/fuzz.ts --seeds 1 --snapshot-threshold 10 --unsafe-snapshots
seed 1: FAIL SnapshotIntegrity violated: node 4 loaded a snapshot at index 11 that differs
        from replaying the committed log
```

**Membership changes** ([`src/raft.ts`](../src/raft.ts)). `addServer` and `removeServer` change the voting membership one server at a time (Raft thesis, chapter 4). The design follows from a few rules:
- *The configuration is a log entry and takes effect when it is appended*, committed or not, on every node. A node derives its membership from the latest `config` entry in its log (falling back to the snapshot's membership, then the initial one), so if the entry is overwritten before it commits, the node goes back to the old configuration without any extra bookkeeping. The membership is stored with every snapshot and sent in `InstallSnapshot`, because compaction would otherwise forget it.
- *One change at a time, and only by a leader that has committed in its own term.* A second change while one is uncommitted is refused (`in-progress`), as is one by a fresh leader whose no-op has not committed yet (`not-ready`). Changes of more than one server are refused (`invalid`). Any majority of one configuration then intersects any majority of the next.
- *Joining servers start empty and silent.* A spawned node knows no configuration, does not campaign, and does vote. The leader replicates to it as soon as the entry naming it is appended, with a snapshot if the log has been compacted.
- *Removed servers cannot disturb the cluster.* A vote or PreVote request from a server outside the receiver's configuration is dropped without even updating the receiver's term (section 4.2.3), so a removed server that never heard of its removal cannot keep deposing leaders.
- *A leader that removes itself keeps leading without counting itself* until the entry commits, then steps down.

The fuzzer found two liveness bugs in this design, both fixed and kept as regression tests (`test/chaos.test.ts`): (1) a quorum that includes brand-new empty servers could not elect anyone, because the new servers refused votes from candidates outside their empty configuration (seed 889); (2) after a leader proposed its own removal and was deposed, it held the freshest log yet refused to campaign, and no one else could win without its vote (seeds 4910 and 8100). A server whose removal is still uncommitted now campaigns, counting votes under the configuration that excludes it.

`SafetyChecker` adds a `ConfigSafety` invariant: each committed configuration differs from the previous one by exactly one server, and every elected leader holds votes from a majority of the configuration it counted under. `--unsafe-config` makes the chaos run propose a two-server change and the checker reports it:

```
$ node bin/fuzz.ts --seed 1 --membership --unsafe-config
seed 1: FAIL ConfigSafety violated: configuration [1,2,3,6,7] committed at index 61 follows [1,2,3]:
        +2/-0 servers instead of exactly one
```

**Batching** (`batchDelay`). A leader normally sends every proposal at once. With `batchDelay: n` it holds entries for up to n ticks and sends them together. See the benchmarks for the trade-off.

**Availability extensions** ([`src/raft.ts`](../src/raft.ts)). All three are from the Raft thesis. PreVote and CheckQuorum are off unless configured.
- **PreVote** (section 9.6): before raising its term, a node asks whether a majority would vote for it. Nodes that have heard from a leader recently say no, so a node returning from a partition can't depose a working leader just by having counted up its term.
- **CheckQuorum**: a leader that hasn't heard from a majority for an election timeout steps down and fails its pending reads.
- **Leadership transfer** (section 3.10): `transferLeadership(target)` stops accepting writes, brings the target up to date and sends it `TimeoutNow`. It gives up after an election timeout if the target never takes over.

Measured over the same 10,000 seeds:

| Options | Leader terms | Committed entries | Client re-proposals |
|---|---|---|---|
| none | 76,977 | 1,387,423 | 215,927 |
| `--pre-vote` | 54,982 | 1,412,124 | 228,603 |
| `--check-quorum` | 81,692 | 1,270,863 | 84,507 |
| `--pre-vote --check-quorum` | 63,522 | 1,269,687 | 82,696 |

PreVote cuts the number of terms by 29%. CheckQuorum cuts re-proposals by 61%, because clients stop reaching leaders that can no longer commit, but in this scenario it also commits 8% fewer entries. The background writes in the chaos run are not retried, so one that finds no leader is simply never made, which is one likely contributor; I haven't isolated the cause. All four configurations pass all 10,000 seeds, as does a run with transfers, PreVote, CheckQuorum and compaction together (54,929 transfers started).

**Simulator** ([`src/sim.ts`](../src/sim.ts), [`src/cluster.ts`](../src/cluster.ts))
- A discrete-event scheduler on a binary heap, with FIFO tie-breaking for determinism
- A network that delays, reorders, drops and duplicates messages, and supports partitions that also cut off messages already in flight
- Node crashes and restarts, where a restarted node gets its persistent state back and nothing else

**Safety checker** ([`src/invariants.ts`](../src/invariants.ts)). It checks the properties from figure 3 of the paper *as events happen*:

| Invariant | Checked when |
|---|---|
| Election Safety: at most one leader per term | every election |
| Leader Completeness: a new leader holds every committed entry | every election |
| State Machine Safety: one entry per committed index, ever | every commit and apply |
| Log Matching: same index and term means an identical prefix | every 50 messages, plus each step |
| Applied in order: no gaps, no repeats per node incarnation | every apply |
| Snapshot integrity: a snapshot equals a replay of the committed log, sessions included | every snapshot taken, installed or reloaded |
| Config safety: committed configurations change by one server; leaders hold a majority of their configuration | every commit and election |
| Exactly once: every acknowledged client request is applied once, in issue order | end of each chaos run |
| Linearizability: client-observed reads and writes have a legal real-time order | end of each chaos run |

**Linearizability checker** ([`src/linearizability.ts`](../src/linearizability.ts), [`src/history.ts`](../src/history.ts)). The invariants above look inside the nodes. This check looks only at what clients saw: when each operation started, when it returned and what it returned. It is a Wing & Gong search with Lowe's memoisation (the approach behind Knossos and Porcupine), run separately for each key. An operation that never got a response may have taken effect at any later point, or never. The tests compare it with a brute-force implementation of the definition on 20,000 random histories.

**Chaos scenario** ([`src/chaos.ts`](../src/chaos.ts), [`src/clients.ts`](../src/clients.ts)). This mixes client writes, session clients that keep re-proposing their outstanding request until it's applied, reading clients that may contact any node claiming to be leader, crashes (biased toward the leader), restarts, random partitions and healing over a lossy network. After the faulty phase it heals everything, then checks **liveness**: a leader is elected, a final write commits, every node converges on an identical state machine, and no committed entry is missing from any log.

## It catches real bugs

`RaftConfig.unsafeCommitPreviousTerms` reintroduces the classic bug from figure 8 of the Raft paper: a leader commits an old-term entry because it sees it on a majority of nodes. The fuzzer finds it:

```
$ node bin/fuzz.ts --seed 2425 --unsafe
seed 2425: FAIL LeaderCompleteness violated: node 2 won term 7 without committed index 13
           (has append(log+=c1.1;)@t2, committed append(log+=c1.1;)@t1)
```

An entry from term 1 was treated as committed. A node that never had it, but whose entry at that index came from a newer term (2), then won an election, so the "committed" write would have been overwritten. It's a rare interleaving: 5 of seeds 1 to 10,000 hit it (1180, 2425, 5851, 8814, 9189). With the correct rule, the same seed passes. Both outcomes are covered in [`test/chaos.test.ts`](../test/chaos.test.ts).

`--unsafe-reads` lets a leader answer reads without the heartbeat round. Stale reads are far more common than the figure-8 bug (2,203 of seeds 1 to 10,000), and the linearizability checker reports them:

```
$ node bin/fuzz.ts --seed 11 --unsafe-reads
seed 11: FAIL Linearizability violated: key r1: no valid order includes get(r1) -> q1=5 by q1
         after 15 linearized operations
```

`--no-sessions` keeps the client retries but drops the session tag. The exactly-once check fails at once:

```
$ node bin/fuzz.ts --seeds 3 --no-sessions
seed 1: FAIL ExactlyOnce violated: request c1.3; was applied 2 times
seed 2: FAIL ExactlyOnce violated: request c1.7; was applied 2 times
seed 3: FAIL ExactlyOnce violated: request c1.3; was applied 3 times
```

Building the simulator also caught some subtle issues during development, in the harness and checker rather than the replication protocol:
- A write accepted by a leader that has been deposed, but doesn't know it yet, is legitimately discarded. Clients must retry against the new leader instead of assuming acceptance means durability.
- Test helpers that share global state across runs break determinism checks. The determinism test compares full traces and logs, so it flags this.
- ReadIndex depends on the new leader's no-op. In the unsafe commit mode, which drops it, reads stalled forever after the last election and showed up as liveness failures.
- Letting the readers read the append-only key made the linearizability search exponential and ran the process out of memory. A value that records the order of concurrent appends forces the search to backtrack over every ordering. Readers now use register keys, and the search has a state budget that fails loudly.

## Benchmarks

`npm run bench` measures on the simulated network, so the numbers are deterministic and reproducible. Time is in simulator ticks (read them as milliseconds: one-way delay is uniform on 1 to 20 ticks, the heartbeat is 50). Means over 3 seeds, no faults beyond the stated message loss.

Commit latency of one write on an idle leader (200 writes per run):

| Cluster size | Drop rate | mean | p50 | p99 |
|---|---|---|---|---|
| 3 | 0 | 14.6 | 14.3 | 27.7 |
| 3 | 0.05 | 15.2 | 15.0 | 28.0 |
| 3 | 0.2 | 20.9 | 18.7 | 69.0 |
| 5 | 0 | 16.5 | 16.7 | 27.3 |
| 5 | 0.05 | 17.7 | 18.0 | 30.0 |
| 5 | 0.2 | 22.4 | 21.3 | 51.3 |
| 7 | 0 | 17.4 | 17.3 | 25.0 |
| 7 | 0.05 | 18.3 | 18.0 | 27.7 |
| 7 | 0.2 | 23.4 | 22.3 | 46.7 |
| 9 | 0 | 17.6 | 18.0 | 24.7 |
| 9 | 0.05 | 18.5 | 18.3 | 27.0 |
| 9 | 0.2 | 23.9 | 23.0 | 46.0 |

Latency is one round trip to the fastest majority, so it grows slowly with cluster size, and loss hurts the tail most: at 20% loss p99 is two to three times the median.

Throughput with 32 writes kept in flight (closed loop, 5,000 ticks):

| Cluster size | Entries committed per 1000 ticks | Messages per entry |
|---|---|---|
| 3 | 6064 | 31.4 |
| 5 | 6167 | 64.7 |
| 7 | 6230 | 98.8 |
| 9 | 6270 | 130.5 |

| Max entries per AppendEntries (5 servers) | Entries committed per 1000 ticks | Messages per entry |
|---|---|---|
| 1 | 167 | 1045.6 |
| 4 | 908 | 874.4 |
| 16 | 3986 | 299.7 |
| 64 | 6167 | 64.7 |

The message counts are high because there is no pipelining: each proposal sends everything the follower has not yet acknowledged, so entries are retransmitted while earlier copies are still in flight. The batch limit therefore matters a lot (a limit of 1 spends about 1,000 messages per entry). Pipelining is the obvious next optimisation, and I have not done it.

A burst of 100 writes proposed at once (5 servers):

| Batch delay (ticks) | Ticks until all committed | Messages per entry |
|---|---|---|
| 0 | 14.0 | 7.85 |
| 2 | 37.3 | 0.26 |
| 5 | 41.0 | 0.29 |
| 10 | 43.7 | 0.29 |
| 20 | 51.0 | 0.24 |

Holding proposals for even 2 ticks cuts messages per entry by about 30x for a burst, at the price of about 23 more ticks until the last one commits. I have not isolated why the cost is that high; a likely part is that a burst of 100 exceeds the batch limit of 64, so it needs a second round trip. Under steady closed-loop load the same setting does not reduce messages, for the reason above.

## Design notes

- **The node is a pure state machine.** `RaftNode` never reads a clock or touches the network. Time, randomness, sending and timers all come through a `Host` interface. That's the only reason deterministic simulation is possible, and the same node could be wired to real sockets behind a different `Host`.
- **Persistence is modelled, not mocked.** A node's `PersistentState` object outlives the node. Because the simulator is single-threaded, every write happens before the node can send its reply. That matches the paper's requirement to persist before responding to RPCs.
- **Fault schedule and protocol randomness use separate PRNG streams.** Changing an election timeout therefore doesn't reshuffle which faults a given seed injects.
- **Invariants throw at the event that breaks them**, not at the end of a run, so the trace ends right where things went wrong.
