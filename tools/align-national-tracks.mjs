import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import { isTrackGap } from '../WebContent/route-app/simulation.js';

// Approximate metres in the local search window. The simulation recomputes
// great-circle distances on the finished paths.
const X = 90000;
const Y = 111195;
const radius = 150;
const step = 80;
const cell = value => Math.floor(value / 400);
const key = (x, y) => x * 100000 + y;
const length = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
const toMeters = ([lon, lat]) => [lon * X, lat * Y];
const toDegrees = ([x, y]) => [Number((x / X).toFixed(6)), Number((y / Y).toFixed(6))];

function project(p, a, b) {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const t = ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / (dx * dx + dy * dy || 1);
  const f = Math.min(1, Math.max(0, t));
  return [a[0] + f * dx, a[1] + f * dy];
}

// Keep the curved portions while removing redundant samples on straight track.
function simplify(points, start, end, result) {
  let error = 1.5;
  let pivot;
  for (let i = start + 1; i < end; i++) {
    const d = length(points[i], project(points[i], points[start], points[end]));
    if (d > error) {
      error = d;
      pivot = i;
    }
  }
  if (!pivot && end - start > 1 && isTrackGap(toDegrees(points[start]), toDegrees(points[end]))) {
    pivot = Math.floor((start + end) / 2);
  }
  if (pivot) {
    simplify(points, start, pivot, result);
    simplify(points, pivot, end, result);
  } else result.push(toDegrees(points[end]));
}

function railIndex(ways) {
  const grid = new Map();
  for (const way of ways) {
    const points = way.map(toMeters);
    for (let i = 1; i < points.length; i++) {
      const a = points[i - 1];
      const b = points[i];
      const span = length(a, b);
      if (!span || span > 25000) continue;
      const segment = { a, b, dx: (b[0] - a[0]) / span, dy: (b[1] - a[1]) / span };
      for (let x = cell(Math.min(a[0], b[0]) - radius); x <= cell(Math.max(a[0], b[0]) + radius); x++) {
        for (let y = cell(Math.min(a[1], b[1]) - radius); y <= cell(Math.max(a[1], b[1]) + radius); y++) {
          const id = key(x, y);
          if (!grid.has(id)) grid.set(id, []);
          grid.get(id).push(segment);
        }
      }
    }
  }
  return grid;
}

function correction(grid, point, from, to, previous) {
  let best = Infinity;
  let offset;
  const span = length(from, to);
  if (!span) return;
  for (const { a, b, dx, dy } of grid.get(key(cell(point[0]), cell(point[1]))) ?? []) {
    const cross = Math.abs(dx * (to[1] - from[1]) - dy * (to[0] - from[0])) / span;
    if (cross > 0.2) continue; // Exclude intersecting tracks with a different heading.
    const target = project(point, a, b);
    const distance = length(target, point);
    if (distance > radius) continue;
    const shift = [target[0] - point[0], target[1] - point[1]];
    // Do not snap towards the end of a nearby track which stops short.
    if (Math.abs(dx * shift[0] + dy * shift[1]) > 2) continue;
    const score = distance + 200 * cross + (previous ? 3 * length(shift, previous) : 0);
    if (score < best) {
      offset = shift;
      best = score;
    }
  }
  return offset;
}

export function alignNationalTracks(network, ways) {
  const grid = railIndex(ways);
  const junctions = new Map();
  // Keep short connectors and endpoints of gaps fixed so that two nearby
  // junctions cannot swap order or collapse onto the same platform.
  for (const { geometry: { coordinates }, properties } of network.features) {
    const a = toMeters(coordinates[0]);
    const b = toMeters(coordinates.at(-1));
    if (properties.approximate || length(a, b) < 2 * radius) {
      junctions.set(a.join(','), [0, 0]);
      junctions.set(b.join(','), [0, 0]);
    }
  }
  let matched = 0;
  let total = 0;
  for (const { geometry, properties } of network.features) {
    if (properties.approximate) continue;
    const path = geometry.coordinates;
    const points = [toMeters(path[0])];
    for (const next of path.slice(1)) {
      const a = points.at(-1);
      const b = toMeters(next);
      const count = Math.ceil(length(a, b) / step);
      for (let i = 1; i < count; i++) {
        points.push([a[0] + (b[0] - a[0]) * i / count, a[1] + (b[1] - a[1]) * i / count]);
      }
      points.push(b);
    }
    const last = points.length - 1;
    const shifts = [];
    for (let i = 0; i <= last; i++) {
      const shift = correction(grid, points[i], points[i - 1] ?? points[i], points[i + 1] ?? points[i], shifts.at(-1));
      if (shift) matched++;
      total++;
      shifts.push(shift ?? [0, 0]);
    }
    // All routes entering a junction must use exactly the same coordinate.
    // Taper abrupt changes in offset, including at the edge of OSM coverage.
    for (const i of [0, last]) {
      const id = points[i].join(',');
      if (!junctions.has(id)) junctions.set(id, shifts[i]);
      shifts[i] = junctions.get(id);
    }
    for (const direction of [1, -1]) {
      for (let i = direction === 1 ? 1 : last - 1; i > 0 && i < last; i += direction) {
        const previous = shifts[i - direction];
        const limit = length(points[i], points[i - direction]) * 0.2;
        const change = length(shifts[i], previous);
        if (change > limit) shifts[i] = previous.map((x, k) => x + (shifts[i][k] - x) * limit / change);
      }
    }
    if (shifts.every(([x, y]) => !x && !y)) continue;
    const adjusted = points.map(([x, y], i) => [x + shifts[i][0], y + shifts[i][1]]);
    const result = [toDegrees(adjusted[0])];
    simplify(adjusted, 0, last, result);
    geometry.coordinates = result;
  }
  return { matched, total };
}

export async function loadRailWays(file) {
  const ways = [];
  const lines = createInterface({ input: createReadStream(file), crlfDelay: Infinity });
  for await (const line of lines) if (line) ways.push(JSON.parse(line));
  return ways;
}
