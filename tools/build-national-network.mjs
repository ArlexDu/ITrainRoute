import { isTrackGap } from '../WebContent/route-app/simulation.js';

const samePoint = (a, b) => a && b && a[0] === b[0] && a[1] === b[1];

// Some feeds repeat a run as A-B-A-B. Collapse only when the two exact
// retraces overlap. A single reversal (for example at a terminus) stays.
export function cleanShape(points) {
  const path = points.filter((point, i) => !samePoint(point, points[i - 1]));
  let previousTurn;
  for (let i = 1; i < path.length - 1; i++) {
    if (!samePoint(path[i - 1], path[i + 1])) continue;
    const first = previousTurn;
    previousTurn = i;
    if (first === undefined) continue;
    let join = first;
    while (join < i && samePoint(path[2 * first - join - 1], path[join + 1])) join++;
    let reverse = i;
    while (reverse > first && samePoint(path[reverse - 1], path[2 * i - reverse + 1])) reverse--;
    if (reverse >= join) continue;
    path.splice(2 * first - join, 2 * (i - first));
    i = Math.max(0, 2 * first - join - 1);
    previousTurn = undefined;
  }
  return path;
}

// Shapes often share hundreds of kilometres of identical track. Store each
// stretch between junctions once, keeping every original bend in that stretch.
export function buildNationalNetwork(shapes) {
  const vertices = new Map();
  const routes = new Map();
  function vertex(position) {
    const key = Math.round(position[0] * 1e5) * 1e8 + Math.round(position[1] * 1e5);
    if (!vertices.has(key)) vertices.set(key, { position, neighbors: new Set(), paths: new Map() });
    return vertices.get(key);
  }

  for (const [id, points] of shapes) {
    const nodes = points.map(vertex);
    if (nodes.length < 2) continue;
    routes.set(id, nodes);
    nodes[0].endpoint = nodes.at(-1).endpoint = true;
    for (let i = 1; i < nodes.length; i++) {
      const a = nodes[i - 1];
      const b = nodes[i];
      if (a === b) throw new Error(`Duplicate adjacent points in ${id}`);
      a.neighbors.add(b);
      b.neighbors.add(a);
      // A train may reverse on an otherwise unbranched track.
      if (nodes[i - 2] === b) a.endpoint = true;
      if (isTrackGap(a.position, b.position)) a.endpoint = b.endpoint = true;
    }
  }

  const features = [];
  const junctions = new Set([...vertices.values()].filter(node => node.endpoint || node.neighbors.size !== 2));
  for (const start of junctions) {
    for (const next of start.neighbors) {
      const coordinates = [start.position];
      let previous = start;
      let current = next;
      while (current) {
        previous.neighbors.delete(current);
        current.neighbors.delete(previous);
        coordinates.push(current.position);
        if (junctions.has(current)) break;
        previous = current;
        current = current.neighbors.values().next().value;
      }
      const approximate = coordinates.length === 2 && isTrackGap(...coordinates);
      features.push({ type: 'Feature', properties: { approximate }, geometry: { type: 'LineString', coordinates } });
      // Signed one-based IDs distinguish forward and reverse traversals.
      start.paths.set(next, features.length);
      current.paths.set(previous, -features.length);
    }
  }

  const references = Object.create(null);
  for (const [id, nodes] of routes) {
    const refs = [];
    for (let i = 0; i < nodes.length - 1;) {
      const ref = nodes[i].paths.get(nodes[i + 1]);
      if (!ref) throw new Error(`Disconnected path in ${id} at point ${i}`);
      refs.push(ref);
      i += features[Math.abs(ref) - 1].geometry.coordinates.length - 1;
    }
    references[id] = refs;
  }
  return { type: 'FeatureCollection', features, shapes: references };
}
