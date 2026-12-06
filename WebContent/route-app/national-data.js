import { prepareMotionTrack, prepareMotionTrain } from './simulation.js';

const dayMs = 86400000;
const daySeconds = 86400;
const dateKey = (epoch) => Number(new Date(epoch).toISOString().slice(0, 10).replaceAll('-', ''));

export function indexNationalFeed(feed) {
  const stations = feed.stations.map(([name, lon, lat, code], id) => ({ name, position: [lon, lat], code, id }));
  const trips = feed.trips.map(([id, code, service, shape, records, motionBucket]) => {
    const stops = records.map(([station, arrival, departure], index) => ({
      ...stations[station], arrival: index ? arrival : null,
      departure: index < records.length - 1 ? departure : null,
    }));
    return { id, code, service, shape, motionBucket, stops, start: stops[0].departure, end: stops.at(-1).arrival };
  });
  const calendars = new Map(Object.entries(feed.calendars).map(([service, dates]) => [service, new Set(dates)]));
  const days = new Set(Object.values(feed.calendars).flat());
  const lookback = Math.floor(trips.reduce((last, { end }) => Math.max(last, end), 0) / daySeconds);
  return {
    version: feed.version,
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

export function loadNationalNetwork(version) {
  return loadJson(`${version}/network.json`);
}

function decodeShape(deltas) {
  let lon = 0;
  let lat = 0;
  const points = [];
  for (let index = 0; index < deltas.length; index += 2) {
    lon += deltas[index];
    lat += deltas[index + 1];
    points.push([lon / 1e5, lat / 1e5]);
  }
  return points;
}
export async function loadNationalShape(version, shape) {
  if (!shape) return [];
  const [bucket, id] = shape;
  return decodeShape((await loadJson(`${version}/${bucket}.json`))[id] ?? []);
}

export function prepareNationalFleet(data, trips) {
  const tracks = new Map();
  const result = new Map();
  for (const trip of trips) {
    const anchors = data.trips[trip.id];
    if (!anchors) continue;
    const [, shape] = trip.shape;
    if (!tracks.has(shape)) tracks.set(shape, prepareMotionTrack(decodeShape(data.shapes[shape])));
    result.set(trip.id, prepareMotionTrain(trip.code, trip.stops, tracks.get(shape), anchors));
  }
  return result;
}

export async function loadNationalFleet(feed, onBucketReady) {
  const buckets = new Map();
  for (const trip of feed.trips) {
    if (!Number.isInteger(trip.motionBucket)) continue;
    if (!buckets.has(trip.motionBucket)) buckets.set(trip.motionBucket, []);
    buckets.get(trip.motionBucket).push(trip);
  }
  const results = await Promise.allSettled([...buckets].map(async ([bucket, trips]) => {
    const data = await loadJson(`${feed.version}/motion-${bucket}.json`);
    onBucketReady(prepareNationalFleet(data, trips));
  }));
  return buckets.size > 0 && results.some(({ status }) => status === 'fulfilled');
}
