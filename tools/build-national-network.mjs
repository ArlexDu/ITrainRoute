// Coalesce overlapping GTFS train shapes into a railway network for the overview map.
export function buildNationalNetwork(buckets) {
  const grid = 1500; // 0.015° at the selected overview scale
  const cells = new Map();

  function cellAt(lon, lat) {
    const x = Math.round(lon / grid);
    const y = Math.round(lat / grid);
    const key = x * 100000 + y;
    if (!cells.has(key)) {
      cells.set(key, { position: [x * 0.015, y * 0.015].map((value) => Number(value.toFixed(3))), neighbors: new Set() });
    }
    return cells.get(key);
  }

  for (const bucket of buckets) {
    for (const points of Object.values(bucket)) {
      let lon = 0;
      let lat = 0;
      let previous = null;
      for (let index = 0; index < points.length; index += 2) {
        const east = points[index];
        const north = points[index + 1];
        lon += east;
        lat += north;
        const cell = cellAt(lon, lat);
        // Do not draw across large gaps in the source geometry.
        if (previous && previous !== cell && Math.hypot(east, north) <= 25000) {
          previous.neighbors.add(cell);
          cell.neighbors.add(previous);
        }
        previous = cell;
      }
    }
  }

  const paths = [];
  const junctions = new Set([...cells.values()].filter(({ neighbors }) => neighbors.size !== 2));
  function trace(start, first) {
    const path = [start.position];
    let previous = start;
    let current = first;
    while (current) {
      previous.neighbors.delete(current);
      current.neighbors.delete(previous);
      path.push(current.position);
      if (junctions.has(current)) break;
      previous = current;
      current = current.neighbors.values().next().value;
    }
    paths.push(path);
  }

  for (const cell of junctions) {
    for (const neighbor of cell.neighbors) trace(cell, neighbor);
  }
  // The remaining components are closed loops without any junction.
  for (const cell of cells.values()) {
    for (const neighbor of cell.neighbors) trace(cell, neighbor);
  }
  return {
    type: 'FeatureCollection',
    features: paths.map((coordinates) => ({
      type: 'Feature',
      properties: {},
      geometry: { type: 'LineString', coordinates },
    })),
  };
}
