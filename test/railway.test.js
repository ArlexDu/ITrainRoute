import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { buildNationalNetwork, cleanShape } from '../tools/build-national-network.mjs';
import { alignNationalTracks } from '../tools/align-national-tracks.mjs';
import { indexNationalFeed, prepareNationalFleet, routePoints } from '../WebContent/route-app/national-data.js';
import {
  inTrackGap, locate, positionAt, prepareMotionTrack, prepareNationalTrain, prepareRailway,
  prepareTimetable, stateAt,
} from '../WebContent/route-app/simulation.js';

const a = [116, 39];
const b = [116.003, 39.001];
const c = [116.003, 39.009];
const d = [116.01, 39.009];
const e = [116.003, 39.015];
const stops = (...points) => points.map((position, index) => ({
  name: position.join(','), position, arrival: index * 180, departure: index * 180 + 60,
}));

test('import preserves interleaved GTFS sequences and anchors on the final network', t => {
  const dir = mkdtempSync(join(tmpdir(), 'itrainroute-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const table = (name, ...rows) => writeFileSync(join(dir, name + '.txt'), rows.join('\n'));
  table('feed_info', 'feed_version', '20261212');
  table('calendar_dates', 'service_id,date,exception_type', 'day,20261212,1');
  table('stops', 'stop_id,stop_name,stop_lat,stop_lon', 'A,Start,39,116', 'C,End,39.009,116.003');
  table('trips', 'trip_id,trip_short_name,service_id,shape_id', '1,G1,day,F', '2,G2,day,R');
  table('stop_times', 'trip_id,stop_id,arrival_time,departure_time,stop_sequence',
    '1,A,10:00:00,10:00:00,1', '1,C,10:05:00,10:05:00,2',
    '2,C,11:00:00,11:00:00,1', '2,A,11:05:00,11:05:00,2');
  table('shapes', 'shape_id,shape_pt_lon,shape_pt_lat,shape_pt_sequence',
    'F,116.003,39.009,3', 'R,116,39,3', 'F,116,39,1', 'R,116.003,39.009,1',
    'R,116.003,39.001,2', 'F,116.003,39.001,2');
  const importer = fileURLToPath(new URL('../tools/import-national-gtfs.mjs', import.meta.url));
  execFileSync(process.execPath, [importer, dir, dir]);
  const feed = indexNationalFeed(JSON.parse(readFileSync(join(dir, 'index.json'))));
  const routes = JSON.parse(readFileSync(join(dir, feed.version, 'routes.json')));
  const fleet = prepareNationalFleet(routes, feed.trips);
  assert.deepEqual(fleet.get('1').track.points, [a, b, c]);
  assert.deepEqual(fleet.get('2').track.points, [c, b, a]);
  for (const train of fleet.values()) assert.equal(train.stops.at(-1).meters, train.track.length);
});

test('fleet follows the same bends, junctions and reverse paths as the map', () => {
  const shapes = new Map([
    ['forward', [a, b, c, d]], ['reverse', [d, c, b, a]],
    ['branch', [e, c, b, a]], ['turn', [a, b, c, b, a]], ['loop', [a, b, c, d, a]],
  ]);
  const network = JSON.parse(JSON.stringify(buildNationalNetwork(shapes)));
  const trips = [...shapes].map(([id, points]) => ({
    id, code: id, shape: id, stops: stops(points[0], c, points.at(-1)),
  }));
  const fleet = prepareNationalFleet(network, trips);
  assert.equal(fleet.size, trips.length);
  for (const [id, points] of shapes) {
    const train = fleet.get(id);
    assert.deepEqual(train.track.points, points);
    assert.deepEqual(positionAt(train.track, stateAt(train, 200).meters), c);
    assert.equal(stateAt(train, 200).speed, 0);
    assert.equal(stateAt(train, 200).status, 'stopped');
    assert.equal(stateAt(train, 360).meters, train.track.length);
  }
  assert.deepEqual(network.shapes.reverse, network.shapes.forward.toReversed().map(ref => -ref));
});

test('removes repeated out-and-back runs without cutting single reversals or separate branches', () => {
  assert.deepEqual(cleanShape([a, a, b, c, d, c, b, c, d, e]), [a, b, c, d, e]);
  assert.deepEqual(cleanShape([a, b, c, b, a]), [a, b, c, b, a]);
  assert.deepEqual(cleanShape([a, b, c, b, d, b, e]), [a, b, c, b, d, b, e]);
});

test('rail alignment follows a nearby curve, ignores crossings and keeps shared junctions connected', () => {
  const split = [116.02, 39];
  const network = buildNationalNetwork(new Map([
    ['main', [a, split, [116.04, 39]]],
    ['branch', [split, [116.02, 39.02]]],
  ]));
  const bend = [116.01, 39.0007];
  const { matched } = alignNationalTracks(network, [
    [[116, 39.0003], bend, [116.02, 39.0003], [116.04, 39.0003]],
    [[116.01, 38.99], [116.01, 39.01]],
  ]);
  assert.ok(matched > 0);
  const main = routePoints(network.features, network.shapes.main);
  const branch = routePoints(network.features, network.shapes.branch);
  assert.ok(main.some(p => Math.abs(p[0] - bend[0]) < 0.0006 && Math.abs(p[1] - bend[1]) < 0.00003));
  assert.ok(main.some(p => p[0] === branch[0][0] && p[1] === branch[0][1]));
  assert.deepEqual(branch.at(-1), [116.02, 39.02]);
});

test('a moving marker lies on the rendered Mercator line, including long diagonal segments', () => {
  const track = prepareMotionTrack([[120, 51], [120.2, 51.15]]);
  const [lon, lat] = positionAt(track, track.length / 2);
  const y = value => Math.asinh(Math.tan(value * Math.PI / 180));
  assert.equal(lon, 120.1);
  assert.ok(Math.abs(y(lat) - (y(51) + y(51.15)) / 2) < 1e-12);
  const bearing = locate(track, track.length / 2, 1).bearing;
  assert.ok(Math.abs(locate(track, track.length / 2, -1).bearing - bearing - 180) < 1e-6);
});

test('a missing stretch is dashed only between its endpoints and cannot carry a marker', () => {
  const far = [117, 39];
  const shape = [a, b, far, [117.003, 39]];
  const network = buildNationalNetwork(new Map([['gap', shape]]));
  const dashed = network.features.filter(f => f.properties.approximate);
  assert.equal(dashed.length, 1);
  assert.deepEqual(dashed[0].geometry.coordinates, [b, far]);
  const track = prepareMotionTrack(shape);
  assert.ok(inTrackGap(track, track.length / 2));
  for (const meters of track.cumulative) assert.ok(!inTrackGap(track, meters));
});

test('missing, out-of-order and impossible routes remain timetable-only', () => {
  assert.ok(prepareNationalTrain('missing', stops(a, d), []).approximate);
  assert.ok(prepareNationalTrain('order', stops(a, d, b), [a, b, c, d]).approximate);
  assert.ok(prepareNationalTrain('fast', stops(a, [117, 39]), [a, [117, 39]]).approximate);
  const loop = prepareNationalTrain('missing', stops(a, a), []);
  assert.ok(Number.isFinite(stateAt(loop, 100).meters));
});

test('Jinghu uses the correct track in both directions and holds its position at Nanjing', () => {
  const profile = JSON.parse(readFileSync(new URL('../WebContent/route-app/jinghu-track-profile.json', import.meta.url)));
  const railway = prepareRailway(profile);
  const travelDate = '2026-12-12';
  const trains = ['VNP', 'AOH'].map((fromStationCode, i) => {
    const names = ['北京南', '南京南', '上海虹桥'];
    if (i) names.reverse();
    const time = value => ({ time: value, dayOffset: 0 });
    return {
      fromStationCode, originServiceDate: travelDate, trainNumber: i, fromStopNumber: 1, toStopNumber: 3,
      stops: [
        { number: 1, station: names[0], departure: time('06:00') },
        { number: 2, station: names[1], arrival: time('10:00'), departure: time('10:05') },
        { number: 3, station: names[2], arrival: time('14:05') },
      ],
    };
  });
  const result = prepareTimetable({ travelDate, trains }, railway);
  assert.equal(result.trains.length, 2);
  for (const [i, train] of result.trains.entries()) {
    assert.equal(train.track, i ? railway.north : railway.south);
    const running = stateAt(train, 8 * 3600);
    assert.ok((running.meters - train.stops[0].meters) * train.direction > 0);
    const stopped = stateAt(train, 10 * 3600 + 90);
    assert.equal(stopped.meters, train.stops[1].meters);
    assert.equal(stopped.speed, 0);
  }
});
