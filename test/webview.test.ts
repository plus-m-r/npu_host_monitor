import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as vm from 'node:vm';
import { renderHtml, PanelViewState } from '../src/webview/html';
import { selectCols, PROC_COLUMNS, ACCEL_COLUMNS, toColView, DEFAULT_PROC_COLUMNS, DEFAULT_ACCEL_COLUMNS } from '../src/columns';
import { HistoryPoint, ResourceScope, Snapshot } from '../src/core/types';

/**
 * The panel paints itself: `src/webview/html.ts` ships an inline script that
 * builds every card from a snapshot payload. That script is a template literal, so
 * `tsc` never reads it and the project's type checks cannot see a name collision
 * inside it — this file is the only place the panel's own code is executed.
 *
 * Scope, stated plainly so the coverage is not over-read: this harness drives the
 * BUILD path (`createElement` / `appendChild`, and any crash in `render()`,
 * `buildCards`, `render*`). Card *contents* are handed to `innerHTML`, which the
 * minimal DOM below keeps an opaque string — so `wireSorters` (which queries
 * `th[data-sort]`) and the live `setProcRows` / `STRIPS` row-height DOM find no
 * real elements and are deliberately NOT exercised here. A test below pins that
 * opacity, so the boundary is a fact of the suite rather than a silent gap.
 *
 * It exists because of a blank panel behind a correct status bar. `renderCpu`
 * declared `const cores = (c.perCore || [])`, which shadowed the outer `cores(n)`
 * formatter for the whole function body, so the `cpu budget` row below it called an
 * array: every frame taken inside a container threw `cores is not a function` out of
 * `render()` before the DOM was touched, leaving the static shell — a title and
 * nothing else. Host frames were fine, which is why a host-only check passes with
 * the bug in place.
 */

const KiB = 1024;
const MiB = 1024 ** 2;
const GiB = 1024 ** 3;

/** The selector shapes the panel asks the DOM for: `tag`, `.class`, `#id`, `[attr]`. */
const TOKEN = /\.([\w-]+)|#([\w-]+)|\[([\w-]+)\]/g;

class FakeEl {
  readonly children: FakeEl[] = [];
  readonly dataset: Record<string, string> = {};
  readonly style: Record<string, string> = {};
  readonly classes = new Set<string>();
  /** Raw attribute names set via setAttribute, so an `[attr]` selector can see them. */
  readonly attrs = new Map<string, string>();
  id = '';
  textContent = '';
  draggable = false;
  title = '';
  parent: FakeEl | null = null;
  private markup = '';

  constructor(readonly tagName: string) {}

  get className(): string {
    return [...this.classes].join(' ');
  }
  set className(v: string) {
    // Mutate in place, like the other readonly collections: `classes` stays readonly.
    this.classes.clear();
    for (const c of String(v).split(/\s+/).filter(Boolean)) this.classes.add(c);
  }
  get innerHTML(): string {
    return this.markup;
  }
  /** Opaque on purpose: this test asserts on the tree, not on parsed markup. */
  set innerHTML(v: string) {
    this.markup = String(v);
    this.children.length = 0;
  }
  get classList(): { add: (...c: string[]) => void; remove: (...c: string[]) => void; contains: (c: string) => boolean } {
    return {
      add: (...c) => c.forEach((x) => this.classes.add(x)),
      remove: (...c) => c.forEach((x) => this.classes.delete(x)),
      contains: (c) => this.classes.has(c),
    };
  }
  appendChild<T extends FakeEl>(child: T): T {
    child.parent = this;
    this.children.push(child);
    return child;
  }
  remove(): void {
    const i = this.parent ? this.parent.children.indexOf(this) : -1;
    if (i >= 0) {
      this.parent!.children.splice(i, 1);
    }
  }
  closest(_selector: string): FakeEl | null {
    return null;
  }
  setAttribute(name: string, value: string): void {
    this.attrs.set(name, value); // keep the raw name too, for `[data-*]` selectors
    if (name.startsWith('data-')) {
      this.dataset[name.slice(5)] = value;
    } else {
      (this as unknown as Record<string, unknown>)[name] = value;
    }
  }
  addEventListener(): void {}
  removeEventListener(): void {}
  querySelectorAll(selector: string): FakeEl[] {
    const out: FakeEl[] = [];
    for (const c of this.children) {
      if (matches(c, selector)) {
        out.push(c);
      }
      out.push(...c.querySelectorAll(selector));
    }
    return out;
  }
  querySelector(selector: string): FakeEl | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
}

function matches(el: FakeEl, selector: string): boolean {
  return selector.split(',').some((raw) => {
    const spec = raw.trim();
    const tag = /^[\w-]+/.exec(spec)?.[0] ?? '';
    if (tag && el.tagName !== tag) {
      return false;
    }
    const rest = spec.slice(tag.length);
    TOKEN.lastIndex = 0;
    let hit: RegExpExecArray | null;
    let tokens = 0;
    while ((hit = TOKEN.exec(rest))) {
      tokens += 1;
      if (hit[1] && !el.classes.has(hit[1])) {
        return false;
      }
      if (hit[2] && el.id !== hit[2]) {
        return false;
      }
      if (hit[3]) {
        // Reflect real attribute state: an explicit attribute, a `data-*` already
        // mapped into dataset, or a truthy backing property — so a selector like
        // `[draggable]` no longer matches an element that never set it.
        const attr = hit[3];
        const present =
          el.attrs.has(attr) ||
          (attr.startsWith('data-') ? attr.slice(5) in el.dataset : attr in el.dataset) ||
          Boolean((el as unknown as Record<string, unknown>)[attr]);
        if (!present) {
          return false;
        }
      }
    }
    return rest === '' || tokens > 0;
  });
}

/** Whose resources a frame describes; the host unless a cgroup bounds it. */
const scope = (patch: Partial<ResourceScope> = {}): ResourceScope => ({
  confined: false,
  kind: 'host',
  cgroupVersion: 2,
  path: '',
  cores: 96,
  hostCores: 96,
  memLimit: null,
  hostMemTotal: 768 * GiB,
  cpuSet: null,
  cpuQuota: null,
  procs: null,
  ioScoped: false,
  detail: 'whole host',
  ...patch,
});

/** Shaped like what `Sampler` really hands `MonitorPanel.update` on this host. */
const snapshot = (patch: Partial<Snapshot> = {}): Snapshot => ({
  ts: 1_766_000_000_000,
  cpu: { cores: 96, usage: 48.4, perCore: new Array(96).fill(12), load: [3.2, 2.8, 2.4], hostCores: 96 },
  memory: { total: 768 * GiB, used: 400 * GiB, free: 260 * GiB, cache: 60 * GiB, buffers: 8 * GiB, swapTotal: 0, swapUsed: 0, origin: 'meminfo' },
  net: {
    rxRate: 2 * MiB,
    txRate: 512 * KiB,
    interfaces: [{ name: 'eth0', rxBytes: 9 * GiB, txBytes: 4 * GiB, rxRate: 2 * MiB, txRate: 512 * KiB, physical: true }],
  },
  disk: {
    readRate: 4 * MiB,
    writeRate: 1 * MiB,
    devices: [{ name: 'nvme0n1', readBytes: 7 * GiB, writtenBytes: 3 * GiB, readRate: 4 * MiB, writeRate: 1 * MiB }],
  },
  accelerators: [
    {
      kind: 'npu',
      label: 'Ascend NPU',
      available: true,
      cards: [
        {
          kind: 'npu', id: 7, name: '910B3', health: 'OK', utilPct: 48, aiCorePct: 48,
          memUsed: 50_322 * MiB, memTotal: 65_536 * MiB, hbmUsed: 50_322 * MiB, hbmTotal: 65_536 * MiB,
          sysMemUsed: 0, sysMemTotal: 0, powerW: 148.9, tempC: 49, busId: '0000:42:00.0', procCount: 1,
        },
      ],
    },
    { kind: 'gpu', label: 'NVIDIA GPU', available: false, reason: 'nvidia-smi not found', cards: [] },
  ],
  processes: [
    { pid: 1_378_439, name: 'python', cpuTicks: 90_000, rss: 46_995 * MiB, cpuPct: 96.1, memPct: 5.9, user: 'root', state: 'R', ppid: 1, threads: 40 },
  ],
  scope: scope(),
  ...patch,
});

const history = (): HistoryPoint[] =>
  [0, 1, 2, 3, 4].map((i) => ({
    ts: 1_766_000_000_000 + i * 2000,
    cpu: 44 + i,
    memory: 400 * GiB + i * MiB,
    npu: 40 + i,
    gpu: -1,
    npuMem: 50 * GiB + i * MiB,
    gpuMem: -1,
    netRx: 2 * MiB + i,
    netTx: 512 * KiB + i,
    diskRead: 4 * MiB,
    diskWrite: 1 * MiB,
  }));

/** Exactly the payload `MonitorPanel.post()` sends: PanelData merged with PanelViewState. */
const payload = (s: Snapshot, hidden: string[] = []): Record<string, unknown> => {
  const view: PanelViewState = {
    hidden,
    order: [],
    charts: {},
    rows: {},
    chartHeight: 72,
    processRows: 8,
    memoryScale: 'auto',
    processColumns: selectCols(PROC_COLUMNS, DEFAULT_PROC_COLUMNS).map(toColView),
    accelColumns: selectCols(ACCEL_COLUMNS, DEFAULT_ACCEL_COLUMNS).map(toColView),
  };
  return { snapshot: s, history: history(), ...view };
};

interface Page {
  /** What the message handler threw, if anything — the blank-panel symptom. */
  readonly error: unknown;
  readonly posts: Array<{ type?: string }>;
  readonly cards: FakeEl;
  readonly toolbar: FakeEl;
  readonly stamp: FakeEl;
}

function paint(s: Snapshot, hidden: string[] = []): Page {
  // The two object arguments only serve local resource URIs, which this panel does
  // not load; the CSP source is what the emitted script tag needs.
  const html = renderHtml({} as never, {} as never, 'vscode-webview://test');
  const script = /<script nonce="[^"]*">([\s\S]*)<\/script>/.exec(html)?.[1];
  assert.ok(script, 'renderHtml must emit exactly one nonce-bearing inline script');

  const byId = new Map<string, FakeEl>();
  for (const id of ['toolbar', 'scope', 'cards', 'stamp']) {
    const el = new FakeEl('div');
    el.id = id;
    byId.set(id, el);
  }
  const posts: Array<{ type?: string }> = [];
  let onMessage: ((event: { data: unknown }) => void) | undefined;
  const sandbox = {
    document: {
      createElement: (tag: string) => new FakeEl(tag),
      getElementById: (id: string) => byId.get(id) ?? null,
      body: new FakeEl('body'),
    },
    window: {
      addEventListener: (type: string, fn: (event: { data: unknown }) => void) => {
        if (type === 'message') {
          onMessage = fn;
        }
      },
    },
    acquireVsCodeApi: () => ({
      postMessage: (m: { type?: string }) => posts.push(m),
      getState: () => undefined,
      setState: () => undefined,
    }),
  };
  vm.runInNewContext(script, sandbox);
  assert.ok(onMessage, 'the panel script must listen for snapshot messages');

  let error: unknown;
  try {
    onMessage!({ data: { type: 'snapshot', data: payload(s, hidden) } });
  } catch (e) {
    error = e;
  }
  return { error, posts, cards: byId.get('cards')!, toolbar: byId.get('toolbar')!, stamp: byId.get('stamp')! };
}

const cardIds = (root: FakeEl): string[] => root.querySelectorAll('.card').map((c) => c.dataset.id ?? '');

/** Everything one card put on screen: its own markup plus its children's. */
function cardHtml(root: FakeEl, id: string): string {
  const card = root.querySelectorAll('.card').find((c) => c.dataset.id === id);
  assert.ok(card, `no card painted with id ${id}`);
  return [card.innerHTML, ...card.children.map((c) => c.innerHTML)].join('\n');
}

const CARDS = ['acc:npu', 'cpu', 'mem', 'io', 'procs'];

test('panel: a host snapshot paints every card', () => {
  const page = paint(snapshot());
  assert.equal(page.error, undefined);
  assert.deepEqual(cardIds(page.cards), CARDS);
  assert.equal(page.stamp.textContent.startsWith('updated '), true);
  // The absent vendor contributes no card: an unavailable gpu never renders "not found".
  assert.equal(cardIds(page.cards).filter((id) => id === 'acc:gpu').length, 0);
});

test('panel: the script announces itself ready before any snapshot arrives', () => {
  // Without this handshake an open panel keeps the payload posted before it loaded
  // and never asks for another, which is the other way a panel ends up empty.
  const page = paint(snapshot());
  assert.equal(page.posts.some((p) => p.type === 'ready'), true);
});

/**
 * Every confined shape `resolveScope` can produce. All of them read the
 * `cpu budget` row, which is where the shadowed `cores` name used to throw.
 */
const CONFINED: Array<{ name: string; snapshot: Snapshot; budget: string }> = [
  {
    name: 'a fractional CPU quota',
    snapshot: snapshot({
      cpu: { cores: 0.75, usage: 96.3, perCore: [], load: [3.2, 2.8, 2.4], hostCores: 96, cgroupScoped: true },
      memory: { total: 320 * MiB, used: 200 * MiB, free: 100 * MiB, cache: 20 * MiB, buffers: 0, swapTotal: 0, swapUsed: 0, origin: 'cgroup' },
      disk: { readRate: null, writeRate: null, devices: [] },
      scope: scope({
        confined: true, kind: 'container', cgroupVersion: 1, path: '/sys/fs/cgroup/cpu/docker/aec5',
        cores: 0.75, cpuQuota: 0.75, memLimit: 320 * MiB, procs: 12, throttlePct: 15.8,
        host: { cpuUsage: 3.9, memUsed: 400 * GiB, memTotal: 768 * GiB }, detail: 'docker/aec5',
      }),
    }),
    budget: '0.75 quota',
  },
  {
    name: 'a cpuset',
    snapshot: snapshot({
      cpu: { cores: 4, usage: 61.5, perCore: [90, 80, 40, 36], perCoreIds: [8, 9, 10, 11], load: [3.2, 2.8, 2.4], hostCores: 96, cgroupScoped: true },
      scope: scope({
        confined: true, kind: 'container', path: '/sys/fs/cgroup/cpuset/docker/aec5',
        cores: 4, cpuSet: [8, 9, 10, 11], memLimit: 32 * GiB, procs: 12, ioScoped: true, detail: 'docker/aec5',
      }),
    }),
    budget: 'cpuset 4 cores',
  },
  {
    name: 'markers alone, no budget',
    snapshot: snapshot({
      disk: { readRate: null, writeRate: null, devices: [] },
      scope: scope({
        confined: true, kind: 'container', path: '/sys/fs/cgroup/memory/docker/aec5',
        // cores != hostCores so the budget row proves it read sc.cores, not the host.
        cores: 48, hostCores: 96, memLimit: null, procs: 12, detail: 'unlimited, host totals apply',
      }),
    }),
    budget: '48 cores',
  },
];

for (const c of CONFINED) {
  test(`panel: a container scoped by ${c.name} still paints every card`, () => {
    const page = paint(c.snapshot);
    assert.equal(page.error, undefined, 'a confined snapshot must not take the panel down');
    assert.deepEqual(cardIds(page.cards), CARDS);
    // Anchor to the `cpu budget` row itself, so the figure is proven to come from
    // that line — not merely to appear somewhere on the card. The `of <n> cores`
    // header would otherwise satisfy a loose match and hide a wrong-source bug.
    const escaped = c.budget.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    assert.match(cardHtml(page.cards, 'cpu'), new RegExp(`cpu budget</span><span>${escaped}`));
  });
}

test('panel: a confined frame states both the container and the host figure', () => {
  const page = paint(CONFINED[0].snapshot);
  const cpu = cardHtml(page.cards, 'cpu');
  assert.match(cpu, /whole host/);
  assert.match(cpu, /throttled/);
  assert.match(cardHtml(page.cards, 'mem'), /whole host/);
  // A quota is not pinned to cores, so the strip is explained rather than empty.
  assert.match(cpu, /a CPU quota is not pinned to cores/);
});

test('panel: a cgroup without io accounting shows no disk figures', () => {
  const page = paint(CONFINED[0].snapshot);
  const io = cardHtml(page.cards, 'io');
  assert.match(io, /this cgroup has no io accounting/);
  assert.equal(io.includes('nvme0n1'), false, 'the host diskstats are not ours to show');
});

test('panel: the default columns reach the tables they belong to', () => {
  const page = paint(snapshot());
  const npu = cardHtml(page.cards, 'acc:npu');
  // The Memory column is the device-memory pair, which the sampler prefers as HBM
  // on a 910B3: 50322 MiB of 65536 MiB.
  assert.match(npu, /<th class="num">Memory<\/th>/);
  assert.match(npu, /910B3/);
  assert.match(npu, /49\.14 GB \/ 64\.00 GB/);
  assert.match(npu, /148\.9 W/);
  const procs = cardHtml(page.cards, 'procs');
  assert.match(procs, /python/);
  assert.match(procs, /1378439/);
});

test('panel: the toolbar mirrors the cards and decodes their titles', () => {
  const page = paint(snapshot());
  assert.equal(page.error, undefined);
  const chips = page.toolbar.children.filter((c) => c.classes.has('chip'));
  // One chip per card, plus the two actions ("reset layout" and "columns").
  assert.equal(chips.length, cardIds(page.cards).length + 2);
  const text = chips.map((c) => c.textContent).join('|');
  // The io card is authored "Network &amp; Disk"; the chip must show the entity decoded.
  assert.match(text, /Network & Disk/);
  assert.equal(text.includes('&amp;'), false, 'the toolbar must not leak the HTML entity');
  assert.match(text, /reset layout/);
});

test('panel: hiding a card dims its toolbar chip rather than removing it', () => {
  const page = paint(snapshot(), ['io']);
  const chips = page.toolbar.children.filter((c) => c.classes.has('chip'));
  const io = chips.find((c) => /Network & Disk/.test(c.textContent));
  assert.ok(io, 'a hidden card still gets a chip so it can be brought back');
  assert.equal(io.classes.has('off'), true);
  assert.equal(cardIds(page.cards).includes('io'), false, 'but it is gone from the grid');
});

test('panel: card contents stay opaque markup, so this DOM covers the build path only', () => {
  // Pins the harness boundary on purpose: the sortable headers live behind
  // innerHTML and are not parsed into elements, so wireSorters/setProcRows have
  // nothing to act on here. If someone later parses innerHTML, this test changes
  // first, before the gap quietly disappears from view.
  const page = paint(snapshot());
  assert.equal(page.cards.querySelectorAll('th').length, 0, 'table markup is not parsed into nodes');
  assert.match(cardHtml(page.cards, 'procs'), /<th[^>]*data-sort="cpu"/, '...but the markup really is there');
});

test('panel script: no callable is shadowed by a local name (the cores / cardEl class)', () => {
  // tsc cannot read the template literal, and the runtime only trips when a frame
  // happens to reach the shadowed call — exactly how `cores` shipped, and how the
  // `setChartHeight(cardEl, ...)` parameter would have shadowed the cardEl builder.
  // Statically forbid any declared function name from being re-bound as a local
  // const/let/var or reused as a parameter: both are the same "x is not a function".
  const html = renderHtml({} as never, {} as never, 'vscode-webview://x');
  const emitted = /<script nonce="[^"]*">([\s\S]*)<\/script>/.exec(html)?.[1];
  assert.ok(emitted, 'expected the emitted inline script');
  // Drop comments so prose like "not a function" cannot create phantom declarations.
  const src = emitted.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');

  const callables = new Set<string>();
  for (const m of src.matchAll(/\bfunction\s+([A-Za-z_$][\w$]*)\s*\(/g)) callables.add(m[1]);
  assert.ok(callables.size > 20, 'sanity: the panel script should declare many helpers');

  const params = new Set<string>();
  for (const m of src.matchAll(/\bfunction\s*[A-Za-z_$\w]*\s*\(([^)]*)\)/g)) {
    for (const p of m[1].split(',')) {
      const id = p.trim().split(/[\s=,]/)[0];
      if (id) params.add(id);
    }
  }
  for (const m of src.matchAll(/([A-Za-z_$][\w$]*)\s*=>/g)) params.add(m[1]);

  const violations: string[] = [];
  for (const name of callables) {
    if (new RegExp(`\\b(?:const|let|var)\\s+${name}\\b`).test(src)) violations.push(`${name} (re-declared)`);
    if (params.has(name)) violations.push(`${name} (parameter)`);
  }
  assert.deepEqual(violations, [], `shadowed callable(s): ${violations.join(', ')}`);
});
