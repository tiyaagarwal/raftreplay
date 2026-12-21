import { Demo, type NodeView } from "./controller.ts";

const SVG = "http://www.w3.org/2000/svg";

function el<T extends Element>(id: string): T {
  const found = document.getElementById(id);
  if (found === null) throw new Error(`missing element #${id}`);
  return found as unknown as T;
}

const ring = el<SVGSVGElement>("ring");
const events = el<HTMLPreElement>("events");
const status = el<HTMLParagraphElement>("status");
const seed = el<HTMLInputElement>("seed");
const speed = el<HTMLInputElement>("speed");
const unsafe = el<HTMLInputElement>("unsafe");
const pause = el<HTMLButtonElement>("pause");

let demo = new Demo(Number(seed.value));
let running = true;

function reset(): void {
  demo = new Demo(Number(seed.value) || 1, unsafe.checked);
  render();
}

function svg(tag: string, attrs: Record<string, string | number>, text?: string): SVGElement {
  const node = document.createElementNS(SVG, tag);
  for (const [name, value] of Object.entries(attrs)) node.setAttribute(name, String(value));
  if (text !== undefined) node.textContent = text;
  return node;
}

/** Built once and updated in place, so a click is never lost to a redraw. */
function createNode(view: NodeView, index: number, count: number) {
  const angle = (index / count) * 2 * Math.PI - Math.PI / 2;
  const x = 250 + 180 * Math.cos(angle);
  const y = 240 + 180 * Math.sin(angle);
  const group = svg("g", { tabindex: 0, role: "button" }) as SVGGElement;
  const circle = svg("circle", { cx: x, cy: y, r: 56 });
  const lines = [-22, -2, 16, 33].map((dy) => svg("text", { x, y: y + dy }));
  group.append(circle, ...lines);
  const act = (): void => {
    demo.toggle(view.id);
    render();
  };
  group.addEventListener("click", act);
  group.addEventListener("keydown", (e) => {
    const key = (e as KeyboardEvent).key;
    if (key !== "Enter" && key !== " ") return;
    e.preventDefault();
    act();
  });
  ring.append(group);
  return { group, lines };
}

const drawn = demo.nodes().map((view, i, all) => createNode(view, i, all.length));

function render(): void {
  demo.nodes().forEach((view, i) => {
    const { group, lines } = drawn[i] as (typeof drawn)[number];
    group.setAttribute("class", `node ${view.role}${view.side === 1 ? " minority" : ""}`);
    group.setAttribute("aria-label", `node ${view.id}, ${view.role}. ${view.up ? "Crash" : "Restart"} it`);
    const text = [
      `n${view.id} · ${view.role}`,
      view.up ? `term ${view.term}` : "click to restart",
      `log ${view.logLength} · commit ${view.up ? view.commitIndex : "–"}`,
      view.up ? `x = ${view.value ?? "empty"}` : "",
    ];
    lines.forEach((line, j) => (line.textContent = text[j] ?? ""));
  });
  const leader = demo.leaderId();
  status.textContent =
    demo.failure ??
    `t = ${demo.now} · ${leader === null ? "no leader" : `latest leader n${leader}`}` +
      (demo.partitioned ? " · network partitioned" : "");
  status.classList.toggle("failure", demo.failure !== null);
  events.textContent = demo.events.join("\n");
}

function on(id: string, action: () => void): void {
  el<HTMLButtonElement>(id).addEventListener("click", () => {
    action();
    render();
  });
}

on("write", () => demo.write());
on("read", () => demo.read());
on("isolate", () => demo.isolateLeader());
on("heal", () => demo.heal());
on("reset", reset);
on("pause", () => {
  running = !running;
  pause.textContent = running ? "Pause" : "Resume";
});
unsafe.addEventListener("change", reset);

setInterval(() => {
  if (!running) return;
  demo.advance(Number(speed.value));
  render();
}, 100);

render();
