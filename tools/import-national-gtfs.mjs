import { createReadStream } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { buildNationalNetwork, cleanShape } from './build-national-network.mjs';
import { alignNationalTracks, loadRailWays } from './align-national-tracks.mjs';
import { routePoints } from '../WebContent/route-app/national-data.js';
import { prepareNationalTrain } from '../WebContent/route-app/simulation.js';

const [source, output, railFile] = process.argv.slice(2);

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

// GTFS allows interleaved shapes and unsorted rows. Preserve the original
// sequence and all bends; shared geometry is compressed after matching stops.
const shapes = new Map();
for (const { shape } of trips.values()) {
  if (shape && !shapes.has(shape)) shapes.set(shape, []);
}
for await (const row of table('shapes.txt')) {
  const points = shapes.get(row.shape_id);
  if (!points) continue;
  const lon = Number(row.shape_pt_lon);
  const lat = Number(row.shape_pt_lat);
  const order = Number(row.shape_pt_sequence);
  if (Number.isFinite(lon) && Number.isFinite(lat) && Number.isInteger(order)) {
    points.push([Math.round(lon * 1e5) / 1e5, Math.round(lat * 1e5) / 1e5, order]);
  }
}
for (const [id, points] of shapes) {
  points.sort((a, b) => a[2] - b[2]);
  const cleaned = cleanShape(points);
  if (cleaned.length < 2) shapes.delete(id);
  else shapes.set(id, cleaned.map(([lon, lat]) => [lon, lat]));
}

const network = buildNationalNetwork(shapes);
if (!network.features.length) throw new Error('GTFS contains no usable network geometry');
shapes.clear();
const profile = JSON.parse(await readFile(new URL('../WebContent/route-app/jinghu-track-profile.json', import.meta.url)));
const ways = Object.values(profile.tracks).map(track => track.points);
if (railFile) {
  for (const way of await loadRailWays(railFile)) ways.push(way);
}
const { matched, total } = alignNationalTracks(network, ways);
console.log(`OSM: ${matched} of ${total} samples matched nearby rails`);

let mapped = 0;
const records = [];
for (const [id, { code, service, shape, stops }] of trips) {
  const refs = network.shapes[shape];
  let anchors = null;
  if (refs) {
    const points = routePoints(network.features, refs);
    const rawStops = stops.map(([station, arrival, departure]) => {
      const [name, lon, lat] = stations[station];
      return { name, position: [lon, lat], arrival, departure };
    });
    const train = prepareNationalTrain(code, rawStops, points);
    if (!train.approximate) {
      anchors = train.stops.map(({ meters }) => meters);
      mapped++;
    }
  }
  records.push([id, code, service, refs ? shape : null,
    stops.map(([station, arrival, departure]) => [station, arrival, departure]), anchors]);
}

const shapeDirectory = join(output, version);
await mkdir(shapeDirectory, { recursive: true });
await writeFile(join(shapeDirectory, 'routes.json'), JSON.stringify(network));
const payload = { version, stations, calendars, trips: records, routeFormat: 2 };
await writeFile(join(output, 'index.tmp'), JSON.stringify(payload));
await rename(join(output, 'index.tmp'), join(output, 'index.json'));
console.log(`GTFS ${version}: ${stations.length} stations, ${trips.size} trips, ${mapped} mapped trips, ${network.features.length} network paths`);
