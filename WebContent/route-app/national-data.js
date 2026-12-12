import { prepareMotionTrack, prepareMotionTrain, prepareNationalTrain } from './simulation.js';

const dayMs = 86400000;
const daySeconds = 86400;
const dateKey = (epoch) => Number(new Date(epoch).toISOString().slice(0, 10).replaceAll('-', ''));

export function indexNationalFeed(feed) {
  const stations = feed.stations.map(([name, lon, lat, code], id) => ({ name, position: [lon, lat], code, id }));
  const trips = feed.trips.map(([id, code, service, shape, records, anchors]) => {
    const stops = records.map(([station, arrival, departure], index) => ({
      ...stations[station], arrival: index ? arrival : null,
      departure: index < records.length - 1 ? departure : null,
    }));
    return {
      id, code, service, stops, start: stops[0].departure, end: stops.at(-1).arrival,
      shape: Array.isArray(shape) ? shape[1] : shape,
      bucket: Array.isArray(shape) ? shape[0] : undefined,
      anchors: feed.routeFormat === 2 ? anchors : undefined,
    };
  });
  const calendars = new Map(Object.entries(feed.calendars).map(([service, dates]) => [service, new Set(dates)]));
  const days = new Set(Object.values(feed.calendars).flat());
  const lookback = Math.floor(trips.reduce((last, { end }) => Math.max(last, end), 0) / daySeconds);
  return {
    version: feed.version,
    routeFormat: feed.routeFormat,
    stations,
    trips,
    services(dayStart) {
      const entries = [];
      const byStation = new Map();
      for (let day = -lookback; day <= 1; day++) {
        const departureDate = dateKey(dayStart + day * dayMs);
        const offset = day * daySeconds;
        for (const trip of trips) {
          if (!calendars.get(trip.service).has(departureDate)) continue;
          const start = trip.start + offset;
          const end = trip.end + offset;
          if (end < 0) continue;
          const entry = { id: `${departureDate}/${trip.id}`, trip, offset, start, end };
          entries.push(entry);
          for (const stop of trip.stops) {
            if (stop.arrival === null || stop.arrival + offset < 0) continue;
            if (!byStation.has(stop.id)) byStation.set(stop.id, []);
            byStation.get(stop.id).push({ entry, arrival: stop.arrival + offset });
          }
        }
      }
      for (const arrivals of byStation.values()) arrivals.sort((a, b) => a.arrival - b.arrival);
      return { entries, byStation, hasToday: days.has(dateKey(dayStart)) };
    },
  };
}

export function activeNationalServices(services, seconds) {
  return services.entries.filter(({ start, end }) => start <= seconds && seconds < end);
}

async function loadJson(path) {
  const response = await fetch(new URL(`./national/${path}`, window.location.href));
  if (!response.ok) throw new Error(`National GTFS request failed (${response.status})`);
  return response.json();
}

export async function openNationalFeed() {
  return indexNationalFeed(await loadJson('index.json'));
}

// Older snapshots store detail and motion at different resolutions. Rebuild
// their shared paths from the detailed points, ignoring the coarse motion data.
async function loadLegacyNetwork(feed) {
  const { buildNationalNetwork, cleanShape } = await import('../../tools/build-national-network.mjs');
  const shapes = new Map();
  const buckets = new Set(feed.trips.map(({ bucket }) => bucket).filter(Number.isInteger));
  await Promise.all([...buckets].map(async bucket => {
    const data = await loadJson(`${feed.version}/${bucket}.json`);
    for (const [id, deltas] of Object.entries(data)) {
      let lon = 0;
      let lat = 0;
      const points = [];
      for (let i = 0; i < deltas.length; i += 2) {
        lon += deltas[i];
        lat += deltas[i + 1];
        points.push([lon / 1e5, lat / 1e5]);
      }
      shapes.set(id, cleanShape(points));
    }
  }));
  return buildNationalNetwork(shapes);
}

export function routePoints(features, refs) {
  const points = [];
  for (const ref of refs) {
    const path = features[Math.abs(ref) - 1].geometry.coordinates;
    // The end of each path is the first point of its successor.
    for (let i = points.length ? 1 : 0; i < path.length; i++) {
      points.push(path[ref > 0 ? i : path.length - i - 1]);
    }
  }
  return points;
}

export function prepareNationalFleet({ shapes, features }, trips) {
  const tracks = new Map();
  const fleet = new Map();
  for (const trip of trips) {
    if (!trip.shape || !shapes[trip.shape] || trip.anchors === null) continue;
    if (!tracks.has(trip.shape)) {
      tracks.set(trip.shape, prepareMotionTrack(routePoints(features, shapes[trip.shape])));
    }
    const track = tracks.get(trip.shape);
    const train = trip.anchors
      ? prepareMotionTrain(trip.code, trip.stops, track, trip.anchors)
      : prepareNationalTrain(trip.code, trip.stops, track.points);
    if (!train.approximate) fleet.set(trip.id, train);
  }
  return fleet;
}

export async function loadNationalRoutes(feed) {
  const data = feed.routeFormat === 2
    ? await loadJson(`${feed.version}/routes.json`)
    : await loadLegacyNetwork(feed);
  return {
    network: { type: data.type, features: data.features },
    fleet: prepareNationalFleet(data, feed.trips),
  };
}
