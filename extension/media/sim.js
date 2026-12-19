// A small force simulation for the star map: springs (links), repulsion
// (Barnes–Hut), collision, and a pull to the centre. It is deterministic: the
// same nodes, links, and starting positions always settle the same way.
// Pinned nodes push and pull but do not move, so what is known about them is
// worked out once: a step costs m log n for the m nodes that move, not for all
// n (while the past is shown, m is the few stars that are new).
(function (root) {
  "use strict";

  function create(nodes, links, opts) {
    const o = Object.assign({ charge: -30, gravity: 0.02, theta: 0.9, decay: 0.38, alphaMin: 0.002, alphaDecay: 0.022, collide: 0.8 }, opts || {});
    const degree = new Float64Array(nodes.length);
    for (const l of links) {
      degree[l.a]++;
      degree[l.b]++;
    }
    for (const l of links) l.bias = degree[l.a] / (degree[l.a] + degree[l.b] || 1);
    // repin must be called after a node was pinned or let go.
    const sim = { nodes, links, alpha: 1, alphaTarget: 0, opts: o, tick, heat, repin: () => (parts = null), done: () => sim.alpha < o.alphaMin };
    let parts = null;

    function split() {
      const moving = nodes.filter((n) => !n.pinned), still = nodes.filter((n) => n.pinned);
      const size = 2 * nodes.reduce((r, n) => Math.max(r, n.r || 0), 0);
      for (const n of still) n.vx = n.vy = 0;
      parts = { moving, size, tree: quadtree(still), grid: gridOf(still, size), links: links.filter((l) => !nodes[l.a].pinned || !nodes[l.b].pinned) };
    }

    function heat(a) {
      sim.alpha = Math.max(sim.alpha, a);
    }

    function tick() {
      sim.alpha += (sim.alphaTarget - sim.alpha) * o.alphaDecay;
      const alpha = sim.alpha;
      if (!parts) split();
      const { moving, size } = parts;
      // Springs.
      for (const l of parts.links) {
        const a = nodes[l.a], b = nodes[l.b];
        let dx = b.x + b.vx - a.x - a.vx || 1e-6, dy = b.y + b.vy - a.y - a.vy || 1e-6;
        const d = Math.sqrt(dx * dx + dy * dy);
        const f = ((d - l.len) / d) * alpha * l.k;
        dx *= f;
        dy *= f;
        if (!b.pinned) {
          b.vx -= dx * l.bias;
          b.vy -= dy * l.bias;
        }
        if (!a.pinned) {
          a.vx += dx * (1 - l.bias);
          a.vy += dy * (1 - l.bias);
        }
      }
      // Repulsion.
      const t2 = o.theta * o.theta;
      for (const tree of [parts.tree, quadtree(moving)]) if (tree) for (const n of moving) if (n.charge) repel(tree, n, alpha, t2);
      // Pull toward the centre (each node may have its own anchor).
      for (const n of moving) {
        const g = (n.gravity === undefined ? o.gravity : n.gravity) * alpha;
        n.vx -= (n.x - (n.ax || 0)) * g;
        n.vy -= (n.y - (n.ay || 0)) * g;
      }
      if (size) collide(moving, [parts.grid, gridOf(moving, size)], size, o.collide);
      for (const n of moving) {
        n.vx *= 1 - o.decay;
        n.vy *= 1 - o.decay;
        n.x += n.vx;
        n.y += n.vy;
      }
    }

    function repel(q, n, alpha, t2) {
      // Iterative walk of the quadtree.
      const stack = [q];
      while (stack.length) {
        const c = stack.pop();
        if (!c.weight) continue;
        const dx = c.cx - n.x, dy = c.cy - n.y;
        let d2 = dx * dx + dy * dy;
        const w = c.size;
        if (c.leaf || (w * w) / t2 < d2) {
          if (c.leaf && c.leaf === n && !c.more) continue;
          if (d2 < 1) d2 = 1;
          let strength = (c.weight * o.charge * alpha) / d2;
          if (c.leaf && c.more) {
            // Several nodes at one point: treat each, skipping n itself.
            for (const m of c.more.concat([c.leaf])) {
              if (m === n) continue;
              const ex = m.x - n.x || 1e-3, ey = m.y - n.y || 1e-3;
              const e2 = Math.max(1, ex * ex + ey * ey);
              const s = (m.charge * o.charge * alpha) / e2;
              n.vx += ex * s;
              n.vy += ey * s;
            }
            continue;
          }
          n.vx += dx * strength;
          n.vy += dy * strength;
          continue;
        }
        for (const k of c.kids) if (k) stack.push(k);
      }
    }
    return sim;
  }

  // quadtree with each cell's total charge and charge-weighted centre.
  function quadtree(nodes) {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const n of nodes) {
      if (n.x < x0) x0 = n.x;
      if (n.y < y0) y0 = n.y;
      if (n.x > x1) x1 = n.x;
      if (n.y > y1) y1 = n.y;
    }
    if (!isFinite(x0)) return null;
    const size = Math.max(x1 - x0, y1 - y0, 1) * 1.0001;
    const rootCell = cell(x0, y0, size);
    for (const n of nodes) if (n.charge) insert(rootCell, n, 0);
    summarize(rootCell);
    return rootCell;
  }

  function cell(x, y, size) {
    return { x, y, size, kids: null, leaf: null, more: null, weight: 0, cx: 0, cy: 0 };
  }

  function insert(c, n, depth) {
    if (!c.kids && !c.leaf) {
      c.leaf = n;
      return;
    }
    if (!c.kids) {
      if (depth > 40 || (Math.abs(c.leaf.x - n.x) < 1e-6 && Math.abs(c.leaf.y - n.y) < 1e-6)) {
        (c.more || (c.more = [])).push(n);
        return;
      }
      const old = c.leaf;
      c.leaf = null;
      c.kids = [null, null, null, null];
      place(c, old, depth);
      if (c.more) {
        for (const m of c.more) place(c, m, depth);
        c.more = null;
      }
    }
    place(c, n, depth);
  }

  function place(c, n, depth) {
    const h = c.size / 2;
    const i = (n.x >= c.x + h ? 1 : 0) + (n.y >= c.y + h ? 2 : 0);
    if (!c.kids[i]) c.kids[i] = cell(c.x + (i & 1 ? h : 0), c.y + (i & 2 ? h : 0), h);
    insert(c.kids[i], n, depth + 1);
  }

  function summarize(c) {
    if (c.leaf) {
      let w = c.leaf.charge, x = c.leaf.x * c.leaf.charge, y = c.leaf.y * c.leaf.charge;
      for (const m of c.more || []) {
        w += m.charge;
        x += m.x * m.charge;
        y += m.y * m.charge;
      }
      c.weight = w;
      c.cx = x / (w || 1);
      c.cy = y / (w || 1);
      return;
    }
    let w = 0, x = 0, y = 0;
    for (const k of c.kids || []) {
      if (!k) continue;
      summarize(k);
      w += k.weight;
      x += k.cx * k.weight;
      y += k.cy * k.weight;
    }
    c.weight = w;
    c.cx = x / (w || 1);
    c.cy = y / (w || 1);
  }

  const cellKey = (x, y) => (x * 73856093) ^ (y * 19349663);

  // gridOf sorts nodes into cells as wide as the largest of all nodes.
  function gridOf(nodes, size) {
    const grid = new Map();
    for (const n of nodes) {
      if (!n.r) continue;
      const key = cellKey(Math.floor(n.x / size), Math.floor(n.y / size));
      (grid.get(key) || grid.set(key, []).get(key)).push(n);
    }
    return grid;
  }

  // collide pushes each of nodes out of what it overlaps. Only n itself is
  // pushed: the other one, if it moves, has its own turn.
  function collide(nodes, grids, size, strength) {
    for (const n of nodes) {
      if (!n.r) continue;
      const gx = Math.floor(n.x / size), gy = Math.floor(n.y / size);
      for (const grid of grids)
        for (let i = -1; i <= 1; i++)
          for (let j = -1; j <= 1; j++) for (const m of grid.get(cellKey(gx + i, gy + j)) || []) if (m !== n) part(n, m, strength);
    }
  }

  function part(n, m, strength) {
    let dx = n.x - m.x, dy = n.y - m.y;
    const min = n.r + m.r;
    let d2 = dx * dx + dy * dy;
    if (d2 >= min * min) return;
    if (d2 === 0) {
      dx = (n.index - m.index) * 1e-3 || 1e-3;
      dy = 1e-3;
      d2 = dx * dx + dy * dy;
    }
    const d = Math.sqrt(d2);
    const push = ((min - d) / d) * strength * 0.5;
    const wn = (m.r * m.r) / (n.r * n.r + m.r * m.r);
    n.vx += dx * push * wn;
    n.vy += dy * push * wn;
  }

  // hash gives a stable pseudo-random number in [0, 1) for a string.
  function hash(s) {
    let h = 2166136261;
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return ((h >>> 0) % 100000) / 100000;
  }

  const api = { create, hash };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.AdhucSim = api;
})(this);
