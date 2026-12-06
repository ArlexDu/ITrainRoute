import { createReadStream } from 'node:fs';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { buildNationalNetwork } from './build-national-network.mjs';
import { prepareNationalTrain } from '../WebContent/route-app/simulation.js';

const [source, output] = process.argv.slice(2);

function csvRow(line) {
  if (!line.includes('"')) return line.split(',');
  return [...line.matchAll(/(?:^|,)(?:"((?:[^"]|"")*)"|([^,]*))/g)]
    .map(([, quoted, plain]) => plain ?? quoted.replaceAll('""', '"'));
}

async function* table(name) {
  const lines = createInterface({ input: createReadStream(join(source, name)), crlfDelay: Infinity });
  let header;
  for await (const line of lines) {
    if (!header) {
      header = csvRow(line.replace(/^\uFEFF/, ''));
      continue;
    }
    if (!line) continue;
    const values = csvRow(line);
    yield Object.fromEntries(header.map((key, index) => [key, values[index]]));
  }
}

function seconds(value) {
  if (!/^\d{2,3}:[0-5]\d:[0-5]\d$/.test(value ?? '')) return null;
  const [hour, minute, second] = value.split(':').map(Number);
  return hour * 3600 + minute * 60 + second;
}

function shapeBucket(id) {
  let hash = 0;
  for (const char of id) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return hash % 128;
}

// Thin densely sampled sections while keeping turns and the two endpoints.
function simplify(points, spacing = 120, corner = 5) {
  const keep = [points[0]];
  for (let index = 1; index < points.length - 1; index++) {
    const [x, y] = points[index];
    const [ax, ay] = keep.at(-1);
    const [bx, by] = points[index + 1];
    const distance = Math.hypot(x - ax, y - ay);
    if (distance < 15) continue;
    const deviation = Math.abs((x - ax) * (by - ay) - (y - ay) * (bx - ax))
      / (Math.hypot(bx - ax, by - ay) || 1);
    if (distance >= spacing || deviation >= corner) keep.push(points[index]);
  }
  keep.push(points.at(-1));
  const deltas = [];
  let x = 0;
  let y = 0;
  for (const [nextX, nextY] of keep) {
    if (nextX === x && nextY === y) continue;
    deltas.push(nextX - x, nextY - y);
    x = nextX;
    y = nextY;
  }
  return deltas;
}

function decode(deltas) {
  let lon = 0;
  let lat = 0;
  const result = [];
  for (let index = 0; index < deltas.length; index += 2) {
    lon += deltas[index];
    lat += deltas[index + 1];
    result.push([lon / 1e5, lat / 1e5]);
  }
  return result;
}

let version;
for await (const row of table('feed_info.txt')) version = row.feed_version;
if (!/^\d{8}$/.test(version)) throw new Error('Missing GTFS feed version');

const stations = [];
const stationIds = new Map();
for await (const row of table('stops.txt')) {
  const lon = Number(row.stop_lon);
  const lat = Number(row.stop_lat);
  if (!row.stop_name || !Number.isFinite(lon) || !Number.isFinite(lat) || lon === 0 || lat === 0) continue;
  stationIds.set(row.stop_id, stations.length);
  stations.push([row.stop_name, lon, lat, row.stop_id]);
}

const calendars = {};
for await (const row of table('calendar_dates.txt')) {
  if (row.exception_type === '1' && /^\d{8}$/.test(row.date)) (calendars[row.service_id] ??= []).push(Number(row.date));
}

const trips = new Map();
for await (const row of table('trips.txt')) {
  if (!row.trip_short_name || !calendars[row.service_id]?.length) continue;
  trips.set(row.trip_id, { code: row.trip_short_name, service: row.service_id, shape: row.shape_id || '', stops: [] });
}
for await (const row of table('stop_times.txt')) {
  const trip = trips.get(row.trip_id);
  if (!trip) continue;
  trip.stops.push([stationIds.get(row.stop_id), seconds(row.arrival_time), seconds(row.departure_time), Number(row.stop_sequence)]);
}
for (const [id, trip] of trips) {
  trip.stops.sort((a, b) => a[3] - b[3]);
  const valid = trip.stops.length >= 2 && trip.stops.every(([station, arrival, departure], index, stops) => (
    station !== undefined
    && (index === 0 || (arrival !== null && arrival > stops[index - 1][2]))
    && (index === stops.length - 1 || (departure !== null && (arrival === null || departure >= arrival)))
  ));
  if (!valid) trips.delete(id);
}
if (!trips.size) throw new Error('No usable GTFS trips');

const required = new Set([...trips.values()].map(({ shape }) => shape).filter(Boolean));
const tripsByShape = new Map();
for (const [id, trip] of trips) {
  if (!trip.shape) continue;
  if (!tripsByShape.has(trip.shape)) tripsByShape.set(trip.shape, []);
  tripsByShape.get(trip.shape).push([id, trip]);
}
const buckets = Array.from({ length: 128 }, () => ({}));
const fleet = Array.from({ length: 16 }, () => ({ shapes: {}, trips: {} }));
const available = new Set();
const mappedTrips = new Set();
let shapeId;
let points = [];
function storeShape() {
  if (points.length < 2) return;
  const bucket = shapeBucket(shapeId);
  buckets[bucket][shapeId] = simplify(points);
  available.add(shapeId);
  const deltas = simplify(points, 900, 32);
  const coordinates = decode(deltas);
  if (coordinates.length < 2) return;
  const motion = fleet[bucket % fleet.length];
  for (const [id, { code, stops }] of tripsByShape.get(shapeId)) {
    const records = stops.map(([station, arrival, departure]) => {
      const [name, lon, lat] = stations[station];
      return { name, position: [lon, lat], arrival, departure };
    });
    const train = prepareNationalTrain(code, records, coordinates, 750);
    if (train.approximate) continue;
    motion.shapes[shapeId] = deltas;
    motion.trips[id] = train.stops.map(({ meters }) => Math.round(meters * 10) / 10);
    mappedTrips.add(id);
  }
}
for await (const row of table('shapes.txt')) {
  if (shapeId !== row.shape_id) {
    storeShape();
    shapeId = row.shape_id;
    points = [];
  }
  if (!required.has(shapeId)) continue;
  const lon = Number(row.shape_pt_lon);
  const lat = Number(row.shape_pt_lat);
  if (Number.isFinite(lon) && Number.isFinite(lat)) points.push([Math.round(lon * 1e5), Math.round(lat * 1e5)]);
}
storeShape();

const shapeDirectory = join(output, version);
await mkdir(shapeDirectory, { recursive: true });
for (const [bucket, shapes] of buckets.entries()) {
  if (Object.keys(shapes).length) await writeFile(join(shapeDirectory, `${bucket}.json`), JSON.stringify(shapes));
}
for (const [bucket, motion] of fleet.entries()) {
  if (Object.keys(motion.trips).length) await writeFile(join(shapeDirectory, `motion-${bucket}.json`), JSON.stringify(motion));
}
const network = buildNationalNetwork(buckets);
if (!network.features.length) throw new Error('GTFS contains no usable network geometry');
await writeFile(join(shapeDirectory, 'network.json'), JSON.stringify(network));
const payload = {
  version, stations, calendars,
  trips: [...trips].map(([id, { code, service, shape, stops }]) => [
    id, code, service, available.has(shape) ? [shapeBucket(shape), shape] : null,
    stops.map(([station, arrival, departure]) => [station, arrival, departure]),
    mappedTrips.has(id) ? shapeBucket(shape) % fleet.length : null,
  ]),
};
await writeFile(join(output, 'index.tmp'), JSON.stringify(payload));
await rename(join(output, 'index.tmp'), join(output, 'index.json'));
console.log(`GTFS ${version}: ${stations.length} stations, ${trips.size} trips, ${mappedTrips.size} mapped trips, ${network.features.length} network paths`);
