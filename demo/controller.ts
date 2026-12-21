/**
 * The browser demo's state, kept free of the DOM so Node can test it.
 * It drives the same Cluster and RaftNode that the fuzzer checks.
 */
import { Cluster } from "../src/cluster.ts";
import type { NodeId, Role } from "../src/raft.ts";

export const SIZE = 5;
const KEY = "x";
const MAX_EVENTS = 40;

export interface NodeView {
  readonly id: NodeId;
  readonly up: boolean;
  readonly role: Role | "down";
  readonly term: number;
  readonly commitIndex: number;
  readonly logLength: number;
  readonly value: string | null;
  /** Which side of the partition the node is on; 0 when the network is whole. */
  readonly side: number;
}

export class Demo {
  readonly unsafeReads: boolean;
  readonly events: string[] = [];
  failure: string | null = null;

  readonly #cluster: Cluster;
  #minority: readonly NodeId[] = [];
  #writes = 0;
  #reads = 0;

  constructor(seed: number, unsafeReads = false) {
    this.unsafeReads = unsafeReads;
    this.#cluster = new Cluster({
      size: SIZE,
      seed,
      raft: { unsafeLocalReads: unsafeReads },
      trace: (line) => this.#record(line),
    });
  }

  get now(): number {
    return this.#cluster.now;
  }

  get partitioned(): boolean {
    return this.#minority.length > 0;
  }

  leaderId(): NodeId | null {
    return this.#cluster.leader()?.id ?? null;
  }

  advance(ticks: number): void {
    if (this.failure !== null) return;
    try {
      this.#cluster.runFor(ticks);
    } catch (error) {
      this.failure = error instanceof Error ? error.message : String(error);
      this.#record(this.failure);
    }
  }

  nodes(): NodeView[] {
    return this.#cluster.ids.map((id) => {
      const node = this.#cluster.node(id);
      return {
        id,
        up: node !== null,
        role: node?.role ?? "down",
        term: node?.term ?? 0,
        commitIndex: node?.commitIndex ?? 0,
        logLength: this.#cluster.logOf(id).lastIndex,
        value: node?.kv.get(KEY) ?? null,
        side: this.#minority.includes(id) ? 1 : 0,
      };
    });
  }

  toggle(id: NodeId): void {
    if (this.#cluster.isUp(id)) this.#cluster.crash(id);
    else this.#cluster.restart(id);
  }

  /** Send a new value to every node that believes it is the leader, as separate clients might. */
  write(): void {
    const leaders = this.#leaders();
    if (leaders.length === 0) this.#note("write refused: there is no leader");
    for (const leader of leaders) {
      const value = `v${++this.#writes}`;
      leader.propose({ kind: "set", key: KEY, value, id: value });
      this.#note(`write ${KEY}=${value} sent to n${leader.id}`);
    }
  }

  /** Ask every self-declared leader for the value, including a stale one. */
  read(): void {
    const leaders = this.#leaders();
    if (leaders.length === 0) this.#note("read refused: there is no leader");
    for (const leader of leaders) {
      const label = `read #${++this.#reads} from n${leader.id}`;
      const committed = this.committedValue();
      this.#note(`${label} requested`);
      leader.read((result) => {
        if (!result.ok) {
          this.#note(`${label} refused`);
          return;
        }
        const value = leader.kv.get(KEY) ?? null;
        const stale = value !== committed ? ` (STALE: committed value was ${committed ?? "empty"})` : "";
        this.#note(`${label} answered ${value ?? "empty"}${stale}`);
      });
    }
  }

  /** The value held by the node that has applied the most entries. */
  committedValue(): string | null {
    let best = -1;
    let value: string | null = null;
    for (const node of this.#cluster.upNodes()) {
      if (node.lastApplied > best) {
        best = node.lastApplied;
        value = node.kv.get(KEY) ?? null;
      }
    }
    return value;
  }

  /** Cut the leader and one follower off from the other three. */
  isolateLeader(): void {
    const leader = this.leaderId();
    if (leader === null) {
      this.#note("cannot partition: there is no leader");
      return;
    }
    const buddy = this.#cluster.ids.find((id) => id !== leader) as NodeId;
    this.#minority = [leader, buddy];
    this.#cluster.partition(
      this.#cluster.ids.filter((id) => !this.#minority.includes(id)),
      this.#minority,
    );
  }

  heal(): void {
    this.#minority = [];
    this.#cluster.heal();
  }

  #leaders() {
    return this.#cluster.upNodes().filter((n) => n.role === "leader");
  }

  #note(message: string): void {
    this.#record(`[t=${String(this.now).padStart(6)}] ${message}`);
  }

  #record(line: string): void {
    this.events.unshift(line);
    if (this.events.length > MAX_EVENTS) this.events.pop();
  }
}
