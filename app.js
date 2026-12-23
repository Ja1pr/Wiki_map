import { crawl, normalizeUrl } from './crawler.js';

const $ = (id) => document.getElementById(id);
const form = $('crawl-form');
const urlInput = $('url');
const limitDepthInput = $('limit-depth');
const depthInput = $('depth');
const limitPagesInput = $('limit-pages');
const maxPagesInput = $('max-pages');
const linksPerPageInput = $('links-per-page');
const sameSiteInput = $('same-site');
const startBtn = $('start');
const stopBtn = $('stop');
const statusEl = $('status');

// The Untangle button is created here, so the HTML does not need to change.
const untangleBtn = document.createElement('button');
untangleBtn.type = 'button';
untangleBtn.textContent = 'Untangle';
untangleBtn.disabled = true;
stopBtn.after(untangleBtn);

const STOP_REASONS = {
  exhausted: 'no new links left',
  depth: 'depth limit reached',
  pageLimit: 'page limit reached',
  nodeLimit: 'map size limit reached',
  stopped: 'stopped by you',
};

// Layout constants (pixels in the SVG coordinate space).
const BOX_H = 36;
const MAX_LABEL = 34;    // longer titles are shortened; the full title is in the tooltip
const GRAVITY = 0.05;    // pull towards the centre (root); higher = more compact map
const LINK_DISTANCE = 120;
const TICKS = 300;       // simulation steps per redraw
const BOX_GAP = 20;      // minimum free space between two boxes, so lines fit between them
const CLEARANCE = 6;     // how far lines stay away from boxes they pass
const CELL = 150;          // size of the grid cells used to find boxes near a line
const BEND_RADIUS = 6;   // rounding of the corners where a line goes around a box

// Pastel palette like a hand-drawn mind map: depth 1 salmon, 2 mint, 3 lavender, deeper peach.
const FILL_BY_DEPTH = { 1: '#f6b8a8', 2: '#bfe6dc', 3: '#d9cbf7' };
const FILL_DEEP = '#fcdcae';
const FILL_ROOT = '#a98bdc';
const LINK_COLOR = '#2f6f5e';

const svg = d3.select('#map');
const defs = svg.append('defs');
const viewport = svg.append('g');
const edgeLayer = viewport.append('g'); // lines are always drawn below the boxes
const nodeLayer = viewport.append('g');
const zoom = d3.zoom().scaleExtent([0.05, 3]).on('zoom', (event) => {
  viewport.attr('transform', event.transform);
});
svg.call(zoom);

let stopRequested = false;
let currentNodes = null;   // Map url -> crawl node
let currentStart = null;
let lastLaidOut = [];      // positioned nodes from the last render, used to fit the view
const positions = new Map(); // url -> {x, y, pinned}, so the layout stays put between redraws
let lastLinks = [];
let dragging = false;
let crawling = false;
let routeFrame = 0;
let finishRouting = () => {}; // bends all remaining lines immediately
let renderCost = 0;        // ms taken by the last redraw, used to slow down live updates
const collapsed = new Set();
let renderQueued = false;

limitDepthInput.addEventListener('change', () => {
  depthInput.disabled = !limitDepthInput.checked;
});

limitPagesInput.addEventListener('change', () => {
  maxPagesInput.disabled = !limitPagesInput.checked;
});

stopBtn.addEventListener('click', () => {
  stopRequested = true;
  stopBtn.disabled = true;
  setStatus('Stopping after the requests in progress…');
});

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  let raw = urlInput.value.trim();
  if (!/^https?:\/\//i.test(raw)) raw = `https://${raw}`;
  const start = normalizeUrl(raw);
  if (!start) {
    setStatus('Please enter a valid http(s) address (Wikipedia links must point to an article).', true);
    return;
  }

  const maxDepth = limitDepthInput.checked
    ? Math.max(0, parseInt(depthInput.value, 10) || 0)
    : null;
  const maxPages = limitPagesInput.checked
    ? Math.max(1, parseInt(maxPagesInput.value, 10) || 40)
    : Infinity;
  // The map-size cap is a rendering safety net; it is only active together with the page limit.
  const maxNodes = limitPagesInput.checked ? 1500 : Infinity;
  const maxLinksPerPage = Math.max(1, parseInt(linksPerPageInput.value, 10) || 10);

  stopRequested = false;
  currentStart = start;
  currentNodes = null;
  collapsed.clear();
  positions.clear();
  lastLaidOut = [];
  lastLinks = [];
  edgeLayer.selectAll('*').remove();
  nodeLayer.selectAll('*').remove();
  startBtn.disabled = true;
  stopBtn.disabled = false;
  untangleBtn.disabled = true;
  setStatus('Starting crawl…');
  crawling = true;
  cancelAnimationFrame(routeFrame);

  try {
    const result = await crawl({
      startUrl: start,
      maxDepth,
      maxPages,
      maxNodes,
      maxLinksPerPage,
      sameSiteOnly: sameSiteInput.checked,
      shouldStop: () => stopRequested,
      onProgress: ({ nodes, fetched, depth, current }) => {
        currentNodes = nodes;
        setStatus(`Loaded ${fetched} pages · found ${nodes.size} · depth ${depth} · ${current}`);
        scheduleRender();
      },
    });

    currentNodes = result.nodes;
    crawling = false;
    render(true);
    const root = result.nodes.get(start);
    if (root.error) {
      setStatus(`Could not load the start page: ${root.error}`, true);
    } else {
      setStatus(
        `Done: ${result.nodes.size} pages mapped, ${result.fetched} loaded. Stopped because ${STOP_REASONS[result.stopReason]}.`,
      );
    }
  } catch (err) {
    setStatus(err.message, true);
  } finally {
    crawling = false;
    startBtn.disabled = false;
    stopBtn.disabled = true;
    untangleBtn.disabled = lastLaidOut.length < 3;
  }
});

untangleBtn.addEventListener('click', () => {
  untangleBtn.disabled = true;
  setStatus('Untangling…');
  // Let the message appear before the browser gets busy.
  setTimeout(() => {
    untangle();
    untangleBtn.disabled = false;
  }, 30);
});

function setStatus(message, isError = false) {
  statusEl.textContent = message;
  statusEl.classList.toggle('error', isError);
}

// Live updates while crawling, throttled so the layout is not recomputed on every page.
function scheduleRender() {
  if (renderQueued) return;
  renderQueued = true;
  setTimeout(() => {
    renderQueued = false;
    render(false);
  }, Math.max(400, renderCost * 4));
}

// Converts the crawl's Map into a nested object (the crawl's spanning tree).
function toTree(nodes, url) {
  const n = nodes.get(url);
  return {
    url,
    title: n.title,
    error: n.error,
    fetched: n.fetched,
    refs: n.refs,
    children: n.children.map((childUrl) => toTree(nodes, childUrl)),
  };
}

// The centre shows the name of the page the crawl started from.
function displayLabel(data) {
  const isRoot = data.url === currentStart;
  let title = data.title || data.url;
  if (isRoot) title = title.replace(/\s+[-–—]\s+Wikipedia$/, '');
  if (title.length > MAX_LABEL) title = `${title.slice(0, MAX_LABEL - 1)}…`;
  const hidden = collapsed.has(data.url) ? ` (+${data.children.length})` : '';
  const failed = data.error ? ' ⚠' : '';
  return title + hidden + failed;
}

function boxWidth(label, isRoot) {
  return isRoot
    ? Math.max(170, label.length * 9.5 + 44)
    : Math.max(90, label.length * 7.4 + 28);
}

function fillFor(d) {
  if (d.isRoot) return FILL_ROOT;
  return FILL_BY_DEPTH[d.depth] ?? FILL_DEEP;
}

// Flattens the visible part of the tree (collapsed branches are left out).
function visibleNodes(data) {
  const out = [];
  const walk = (node, depth, parentUrl) => {
    out.push({
      data: node,
      depth,
      isRoot: depth === 0,
      parentUrl,
      w: boxWidth(displayLabel(node), depth === 0),
    });
    if (!collapsed.has(node.url)) {
      for (const child of node.children) walk(child, depth + 1, node.url);
    }
  };
  walk(data, 0, null);
  return out;
}

// Pushes boxes apart until none are closer than BOX_GAP. Fixed boxes do not move.
function separate(items, isFixed) {
  for (let pass = 0; pass < 200; pass++) {
    let moved = false;
    const sorted = [...items].sort((a, b) => a.x - b.x);
    const maxW = Math.max(...items.map((d) => d.w));
    for (let i = 0; i < sorted.length; i++) {
      const a = sorted[i];
      for (let j = i + 1; j < sorted.length; j++) {
        const b = sorted[j];
        if (b.x - a.x > maxW + BOX_GAP) break;
        const ox = (a.w + b.w) / 2 + BOX_GAP - Math.abs(b.x - a.x);
        const oy = BOX_H + BOX_GAP - Math.abs(b.y - a.y);
        if (ox <= 0.01 || oy <= 0.01) continue;
        const fa = isFixed(a);
        const fb = isFixed(b);
        if (fa && fb) continue;
        const shareA = fa ? 0 : fb ? 1 : 0.5;
        const axis = ox < oy ? 'x' : 'y';
        const push = (Math.min(ox, oy) + 0.5) * (b[axis] >= a[axis] ? 1 : -1);
        a[axis] -= push * shareA;
        b[axis] += push * (1 - shareA);
        moved = true;
      }
    }
    if (!moved) break;
  }
}

// Where (0..1) the segment p-q enters the box r, or null if it does not cross it.
function hitTime(p, q, r) {
  let t0 = 0;
  let t1 = 1;
  for (const [from, delta, lo, hi] of [[p.x, q.x - p.x, r.x0, r.x1], [p.y, q.y - p.y, r.y0, r.y1]]) {
    if (delta === 0) {
      if (from <= lo || from >= hi) return null;
      continue;
    }
    const a = (lo - from) / delta;
    const b = (hi - from) / delta;
    t0 = Math.max(t0, Math.min(a, b));
    t1 = Math.min(t1, Math.max(a, b));
    if (t0 >= t1) return null;
  }
  return t0;
}

function obstacle(d) {
  const hw = d.w / 2 + CLEARANCE;
  const hh = BOX_H / 2 + CLEARANCE;
  return { d, x0: d.sx - hw, x1: d.sx + hw, y0: d.sy - hh, y1: d.sy + hh };
}

// Sorts boxes into square cells, so a line is only checked against the boxes near it.
function indexBoxes(list) {
  const cells = new Map();
  for (const r of list) {
    for (let cx = Math.floor(r.x0 / CELL); cx <= Math.floor(r.x1 / CELL); cx++) {
      for (let cy = Math.floor(r.y0 / CELL); cy <= Math.floor(r.y1 / CELL); cy++) {
        const key = `${cx},${cy}`;
        if (!cells.has(key)) cells.set(key, []);
        cells.get(key).push(r);
      }
    }
  }
  return cells;
}

// The first box the segment p-q runs into, other than its two end boxes a and b.
function firstBlocker(p, q, cells, a, b) {
  let best = null;
  let bestT = Infinity;
  const left = Math.min(p.x, q.x);
  const right = Math.max(p.x, q.x);
  const slope = right > left ? (q.y - p.y) / (q.x - p.x) : 0;
  // Walk the columns of cells under the segment and look only at the rows it passes.
  for (let cx = Math.floor(left / CELL); cx <= Math.floor(right / CELL); cx++) {
    const y0 = right > left ? p.y + (Math.max(left, cx * CELL) - p.x) * slope : p.y;
    const y1 = right > left ? p.y + (Math.min(right, (cx + 1) * CELL) - p.x) * slope : q.y;
    const last = Math.floor(Math.max(y0, y1) / CELL);
    for (let cy = Math.floor(Math.min(y0, y1) / CELL); cy <= last; cy++) {
      for (const r of cells.get(`${cx},${cy}`) || []) {
        if (r.d === a || r.d === b) continue;
        const t = hitTime(p, q, r);
        if (t !== null && t < bestT) {
          best = r;
          bestT = t;
        }
      }
    }
  }
  return best;
}

// Shortest path from box a to box b that goes around all other boxes (A* over box corners).
function route(a, b, boxes) {
  const start = { x: a.sx, y: a.sy };
  const goal = { x: b.sx, y: b.sy };
  if (!firstBlocker(start, goal, boxes, a, b)) return [start, goal];

  const dist = (p, q) => Math.hypot(p.x - q.x, p.y - q.y);
  const points = new Map(); // one object per corner: {x, y, g, prev, done}
  const corners = (r) => [[r.x0 - 1, r.y0 - 1], [r.x1 + 1, r.y0 - 1], [r.x1 + 1, r.y1 + 1], [r.x0 - 1, r.y1 + 1]]
    .map(([x, y]) => {
      const key = `${x},${y}`;
      if (!points.has(key)) points.set(key, { x, y, g: Infinity });
      return points.get(key);
    });

  start.g = 0;
  const open = [start];
  for (let step = 0; open.length && step < 600; step++) {
    let bi = 0;
    for (let i = 1; i < open.length; i++) {
      if (open[i].g + dist(open[i], goal) < open[bi].g + dist(open[bi], goal)) bi = i;
    }
    const p = open.splice(bi, 1)[0];
    if (p === goal) {
      const path = [];
      for (let n = goal; n; n = n.prev) path.unshift(n);
      return path;
    }
    p.done = true;
    // Try the goal; whenever a box is in the way, try that box's corners instead.
    const targets = [goal];
    const tried = new Set(targets);
    while (targets.length) {
      const q = targets.pop();
      const hit = firstBlocker(p, q, boxes, a, b);
      if (hit) {
        for (const c of corners(hit)) {
          if (!tried.has(c)) {
            tried.add(c);
            targets.push(c);
          }
        }
      } else if (q !== p && !q.done) {
        const g = p.g + dist(p, q);
        if (g < (q.g ?? Infinity)) {
          if (!open.includes(q)) open.push(q);
          q.g = g;
          q.prev = p;
        }
      }
    }
  }
  return [start, goal]; // no way around found (for example a box boxed in by dragged ones)
}

function pathData(points) {
  let d = `M${points[0].x},${points[0].y}`;
  for (let i = 1; i < points.length - 1; i++) {
    const p = points[i];
    const near = (q) => {
      const len = Math.hypot(q.x - p.x, q.y - p.y) || 1;
      const t = Math.min(BEND_RADIUS, len / 2) / len;
      return `${p.x + (q.x - p.x) * t},${p.y + (q.y - p.y) * t}`;
    };
    d += ` L${near(points[i - 1])} Q${p.x},${p.y} ${near(points[i + 1])}`;
  }
  const last = points[points.length - 1];
  return `${d} L${last.x},${last.y}`;
}

// Draws the lines. With "moved", only those touching or crossing that box are redone.
// Otherwise all lines appear straight at once and are then bent around the boxes in
// short slices, so the page keeps responding even with thousands of lines.
function drawEdges(moved) {
  const paths = edgeLayer.selectAll('path.edge')
    .data(lastLinks, (l) => l.key)
    .join('path')
    .attr('class', 'edge');
  const boxes = indexBoxes(lastLaidOut.map(obstacle));

  if (moved) {
    const movedBox = indexBoxes([obstacle(moved)]);
    paths.each(function (l) {
      const stale = l.source === moved || l.target === moved
        || l.points.some((p, i) => i > 0 && firstBlocker(l.points[i - 1], p, movedBox));
      if (!stale) return;
      l.points = route(l.source, l.target, boxes);
      d3.select(this).attr('d', pathData(l.points));
    });
    return;
  }

  paths.attr('d', (l) => {
    l.points = [{ x: l.source.sx, y: l.source.sy }, { x: l.target.sx, y: l.target.sy }];
    return pathData(l.points);
  });
  cancelAnimationFrame(routeFrame);
  finishRouting = () => {};
  // While crawling the map changes all the time, so the bending waits until the end.
  if (crawling) return;

  const todo = paths.nodes();
  let next = 0;
  const work = (milliseconds) => {
    const end = performance.now() + milliseconds;
    while (next < todo.length && performance.now() < end) {
      const path = todo[next++];
      const l = d3.select(path).datum();
      l.points = route(l.source, l.target, boxes);
      path.setAttribute('d', pathData(l.points));
    }
  };
  const slice = () => {
    work(12);
    if (next < todo.length) routeFrame = requestAnimationFrame(slice);
  };
  finishRouting = () => {
    cancelAnimationFrame(routeFrame);
    work(Infinity);
  };
  slice();
}

function placeNodes() {
  nodeLayer.selectAll('g.node').attr('transform', (d) => `translate(${d.sx},${d.sy})`);
}

// Boxes can be dragged; a dropped box stays where it was put.
const drag = d3.drag()
  .clickDistance(4)
  .on('start', (event, d) => {
    dragging = true;
    d.from = { x: d.x, y: d.y };
  })
  .on('drag', function (event, d) {
    d.x = d.sx = event.x;
    d.y = d.sy = event.y;
    d3.select(this).raise().attr('transform', `translate(${d.sx},${d.sy})`);
    drawEdges(d);
  })
  .on('end', (event, d) => {
    dragging = false;
    if (Math.hypot(d.x - d.from.x, d.y - d.from.y) <= 4) return;
    d.pinned = true;
    // Make room around the dropped box, then tidy up all lines.
    separate(lastLaidOut, (n) => n === d || n.pinned);
    for (const n of lastLaidOut) {
      n.sx = n.x;
      n.sy = n.y;
      positions.set(n.data.url, { x: n.x, y: n.y, pinned: n.pinned });
    }
    placeNodes();
    drawEdges();
  });

// True if the segments a-b and c-d cross (touching at an end does not count).
function segmentsCross(a, b, c, d) {
  const side = (p, q, r) => (q.x - p.x) * (r.y - p.y) - (q.y - p.y) * (r.x - p.x);
  return side(a, b, c) * side(a, b, d) < 0 && side(c, d, a) * side(c, d, b) < 0;
}

// Number of pairs of unrelated lines that cross, as they are drawn.
function countCrossings(links) {
  let count = 0;
  for (let i = 0; i < links.length; i++) {
    const l = links[i];
    for (let j = i + 1; j < links.length; j++) {
      const m = links[j];
      if (l.source === m.source || l.source === m.target
        || l.target === m.source || l.target === m.target) continue;
      const crosses = l.points.some((p, a) => a > 0
        && m.points.some((q, b) => b > 0 && segmentsCross(l.points[a - 1], p, m.points[b - 1], q)));
      if (crosses) count++;
    }
  }
  return count;
}

// Moves one box at a time (or swaps two) and keeps a change only if it removes crossings
// or, with the same number of crossings, makes the lines shorter. The start page stays put.
function improveLayout(items, links, milliseconds) {
  const incident = new Map(items.map((d) => [d, []]));
  for (const l of links) {
    incident.get(l.source).push(l);
    incident.get(l.target).push(l);
  }
  const cost = (own) => {
    const mine = new Set(own);
    let total = 0;
    for (const l of own) {
      const a = l.source;
      const b = l.target;
      total += Math.hypot(a.x - b.x, a.y - b.y) / 1000;
      for (const m of links) {
        const c = m.source;
        const d = m.target;
        if (a === c || a === d || b === c || b === d) continue;
        if (segmentsCross(a, b, c, d)) total += mine.has(m) ? 0.5 : 1;
      }
    }
    return total;
  };
  const isFree = (n) => items.every((o) => o === n
    || Math.abs(o.x - n.x) >= (o.w + n.w) / 2 + BOX_GAP
    || Math.abs(o.y - n.y) >= BOX_H + BOX_GAP);

  const deadline = performance.now() + milliseconds;
  let improved = true;
  while (improved && performance.now() < deadline) {
    improved = false;
    for (const n of items.slice(1)) {
      if (performance.now() >= deadline) break;
      const near = incident.get(n).map((l) => (l.source === n ? l.target : l.source));
      if (!near.length) continue;

      // Try places around the neighbours and around their common middle.
      const mid = {
        x: near.reduce((sum, o) => sum + o.x, 0) / near.length,
        y: near.reduce((sum, o) => sum + o.y, 0) / near.length,
      };
      let current = cost(incident.get(n));
      for (const centre of [mid, ...near.slice(0, 4)]) {
        for (let k = 0; k < 6; k++) {
          const from = { x: n.x, y: n.y };
          n.x = centre.x + 130 * Math.cos((k * Math.PI) / 3);
          n.y = centre.y + 90 * Math.sin((k * Math.PI) / 3);
          const next = isFree(n) ? cost(incident.get(n)) : Infinity;
          if (next < current - 0.01) {
            current = next;
            improved = true;
          } else {
            Object.assign(n, from);
          }
        }
      }

      // Try swapping places with boxes close to it.
      const others = items.slice(1)
        .filter((o) => o !== n)
        .sort((p, q) => Math.hypot(p.x - n.x, p.y - n.y) - Math.hypot(q.x - n.x, q.y - n.y))
        .slice(0, 8);
      for (const o of others) {
        const both = [...new Set([...incident.get(n), ...incident.get(o)])];
        const swap = () => {
          [n.x, o.x] = [o.x, n.x];
          [n.y, o.y] = [o.y, n.y];
        };
        const was = cost(both);
        swap();
        if (cost(both) < was - 0.01) improved = true;
        else swap();
      }
    }
  }
}

function untangle() {
  if (lastLaidOut.length < 3) return;
  const items = lastLaidOut;
  finishRouting();
  const before = countCrossings(lastLinks);
  const old = items.map((d) => ({ x: d.x, y: d.y }));

  const apply = () => {
    for (const d of items) {
      d.sx = d.x;
      d.sy = d.y;
    }
    drawEdges();
  };
  improveLayout(items, lastLinks, 4000);
  separate(items, (d) => d.isRoot);
  apply();
  finishRouting();
  const after = countCrossings(lastLinks);

  if (after >= before) {
    items.forEach((d, i) => Object.assign(d, old[i]));
    apply();
    setStatus(`Could not remove any more line crossings (${before} left).`);
    return;
  }
  // Pin everything, so that collapsing a branch does not tangle the map again.
  for (const d of items) {
    d.pinned = true;
    positions.set(d.data.url, { x: d.x, y: d.y, pinned: true });
  }
  placeNodes();
  fitView();
  setStatus(`Untangled: line crossings went from ${before} to ${after}. Click again to try for more.`);
}

function render(fitAfter) {
  if (!currentNodes || !currentStart) return;
  if (dragging) {
    // Do not move things under the mouse; try again shortly.
    setTimeout(() => render(fitAfter), 200);
    return;
  }
  const startedAt = performance.now();

  const data = toTree(currentNodes, currentStart);
  const items = visibleNodes(data);
  const byUrl = new Map(items.map((d) => [d.data.url, d]));

  // Starting positions: the remembered ones, or just next to the parent for new pages.
  for (const d of items) {
    const saved = positions.get(d.data.url);
    if (saved) {
      d.x = saved.x;
      d.y = saved.y;
      if (saved.pinned) {
        d.pinned = true;
        d.fx = saved.x;
        d.fy = saved.y;
      }
    } else {
      const parent = d.parentUrl ? byUrl.get(d.parentUrl) : null;
      d.x = (parent ? parent.x : 0) + (Math.random() - 0.5) * 80;
      d.y = (parent ? parent.y : 0) + (Math.random() - 0.5) * 80;
    }
  }
  // The start page stays in the centre (unless dragged); everything else is pulled around it.
  const root = items[0];
  if (!root.pinned) {
    root.x = root.fx = 0;
    root.y = root.fy = 0;
  }

  // Every connection is one undirected link per pair of connected pages:
  // branch links and links between two pages that were both found.
  const seen = new Set();
  const links = [];
  const addLink = (a, b) => {
    const key = [a, b].sort().join('\n');
    if (seen.has(key)) return;
    seen.add(key);
    links.push({ key, source: a, target: b });
  };
  for (const d of items) {
    for (const child of d.data.children) {
      if (byUrl.has(child.url)) addLink(d.data.url, child.url);
    }
    for (const target of d.data.refs) {
      if (byUrl.has(target)) addLink(d.data.url, target);
    }
  }

  // Gravity layout: connected pages attract, all pages repel, boxes do not overlap,
  // and a central pull keeps the map together.
  const sim = d3.forceSimulation(items)
    .force('link', d3.forceLink(links).id((d) => d.data.url).distance(LINK_DISTANCE).strength(0.5))
    .force('charge', d3.forceManyBody().strength(-220))
    .force('collide', d3.forceCollide((d) => Math.hypot(d.w / 2, BOX_H / 2) * 0.85 + 6).iterations(2))
    .force('gravityX', d3.forceX(0).strength(GRAVITY))
    .force('gravityY', d3.forceY(0).strength(GRAVITY))
    .stop();
  // Big maps get fewer steps; they start from the previous positions anyway.
  const ticks = Math.round(Math.max(60, TICKS * Math.min(1, 150 / items.length)));
  sim.alphaDecay(1 - 0.001 ** (1 / ticks));
  for (let i = 0; i < ticks; i++) sim.tick();

  separate(items, (d) => d.isRoot || d.pinned);

  for (const d of items) {
    d.sx = d.x;
    d.sy = d.y;
    positions.set(d.data.url, { x: d.x, y: d.y, pinned: d.pinned });
  }
  lastLaidOut = items;
  // forceLink has replaced the urls in source/target with the node objects.
  lastLinks = links;
  drawEdges();

  const groups = nodeLayer.selectAll('g.node')
    .data(items, (d) => d.data.url)
    .join((enter) => {
      const g = enter.append('g').attr('class', 'node').call(drag);
      g.append('title');
      g.append('rect');
      const a = g.append('a');
      a.append('text').attr('dy', '0.35em').attr('text-anchor', 'middle');
      // Clicking the text opens the page; clicking the rest of the box collapses/expands.
      a.on('click', (event) => event.stopPropagation());
      return g;
    });

  placeNodes();

  groups.select('title')
    .text((d) => `${d.data.title}\n${d.data.url}`);

  groups.select('rect')
    .attr('x', (d) => -d.w / 2)
    .attr('y', -BOX_H / 2)
    .attr('width', (d) => d.w)
    .attr('height', BOX_H)
    .attr('rx', (d) => (d.isRoot ? 14 : d.depth >= 3 ? BOX_H / 2 : 10))
    .attr('fill', fillFor)
    .attr('class', (d) => {
      const classes = [];
      if (collapsed.has(d.data.url) && d.data.children.length) classes.push('collapsed');
      if (d.data.error) classes.push('failed');
      return classes.join(' ');
    })
    .on('click', (_, d) => {
      if (d.isRoot || !d.data.children.length) return;
      if (collapsed.has(d.data.url)) collapsed.delete(d.data.url);
      else collapsed.add(d.data.url);
      render(false);
    });

  groups.select('a')
    .attr('href', (d) => d.data.url)
    .attr('target', '_blank')
    .attr('rel', 'noopener noreferrer');

  groups.select('text')
    .text((d) => displayLabel(d.data))
    .attr('class', (d) => {
      if (d.isRoot) return 'root-text';
      return !d.data.fetched && !d.data.error ? 'unexpanded' : '';
    });

  renderCost = performance.now() - startedAt;
  if (fitAfter) fitView();
}

function fitView() {
  if (!lastLaidOut.length) return;
  const rect = svg.node().getBoundingClientRect();
  const minX = Math.min(...lastLaidOut.map((d) => d.sx - d.w / 2));
  const maxX = Math.max(...lastLaidOut.map((d) => d.sx + d.w / 2));
  const minY = Math.min(...lastLaidOut.map((d) => d.sy - BOX_H / 2));
  const maxY = Math.max(...lastLaidOut.map((d) => d.sy + BOX_H / 2));
  // Fit the map, but never smaller than 50%: large maps then stay readable and can be zoomed out.
  const k = Math.max(0.5, Math.min(1.2, rect.width / (maxX - minX + 80), rect.height / (maxY - minY + 80)));
  const tx = rect.width / 2 - ((minX + maxX) / 2) * k;
  const ty = rect.height / 2 - ((minY + maxY) / 2) * k;
  svg.transition().duration(400).call(zoom.transform, d3.zoomIdentity.translate(tx, ty).scale(k));
}