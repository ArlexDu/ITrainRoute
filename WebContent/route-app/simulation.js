const EARTH_RADIUS = 6371008.8;
const RADIANS = Math.PI / 180;
const DAY_SECONDS = 86400;
const MAX_SERVICE_SPEED = 350 / 3.6;
const MAX_TRACK_STEP = 25000;

function distance(a, b) {
  const dLat = (b[1] - a[1]) * RADIANS;
  const dLng = (b[0] - a[0]) * RADIANS;
  const halfChord = Math.sin(dLat / 2) ** 2
    + Math.cos(a[1] * RADIANS) * Math.cos(b[1] * RADIANS) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS * Math.asin(Math.sqrt(halfChord));
}

// MapLibre draws a straight segment in Web Mercator between GeoJSON vertices.
// Linear latitude interpolation can miss that line on long diagonal sections.
function mercatorY(latitude) {
  return Math.asinh(Math.tan(latitude * RADIANS));
}

function mix(a, b, fraction) {
  if (fraction === 0) return [a[0], a[1]];
  if (fraction === 1) return [b[0], b[1]];
  const y = mercatorY(a[1]);
  const latitude = Math.atan(Math.sinh(y + (mercatorY(b[1]) - y) * fraction)) / RADIANS;
  return [a[0] + (b[0] - a[0]) * fraction, latitude];
}

function projectStation(position, points, cumulative, maxError = Infinity, start = -Infinity, end = Infinity) {
  let nearest = { error: Infinity };
  const y = mercatorY(position[1]);
  const latitudeRange = maxError / EARTH_RADIUS / RADIANS;
  for (let index = 1; index < points.length; index++) {
    if (cumulative[index] <= start) continue;
    if (cumulative[index - 1] > end) break;
    const a = points[index - 1];
    const b = points[index];
    if (Math.min(a[1], b[1]) > position[1] + latitudeRange
      || Math.max(a[1], b[1]) < position[1] - latitudeRange) continue;
    const ay = mercatorY(a[1]);
    const dx = (b[0] - a[0]) * RADIANS;
    const dy = mercatorY(b[1]) - ay;
    const dot = (position[0] - a[0]) * RADIANS * dx + (y - ay) * dy;
    const fraction = Math.max(0, Math.min(1, dot / (dx ** 2 + dy ** 2) || 0));
    const meters = cumulative[index - 1] + fraction * (cumulative[index] - cumulative[index - 1]);
    if (meters <= start || meters > end) continue;
    const projected = mix(a, b, fraction);
    const error = distance(position, projected);
    if (error < nearest.error) nearest = { error, position: projected, meters };
  }
  return nearest;
}

function trackDistances(points) {
  const cumulative = [0];
  for (let index = 1; index < points.length; index++) {
    cumulative.push(cumulative[index - 1] + distance(points[index - 1], points[index]));
  }
  return cumulative;
}

function prepareTrack(track, stationPositions) {
  const points = track.points;
  const cumulative = trackDistances(points);
  const stations = Object.entries(stationPositions).map(([name, position]) => {
    const anchor = projectStation(position, points, cumulative);
    if (anchor.error > 200) throw new Error(`车站 ${name} 离京沪轨道过远（${Math.round(anchor.error)} m）`);
    return { name, ...anchor };
  }).sort((a, b) => a.meters - b.meters);
  return { points, cumulative, stations, length: cumulative.at(-1) };
}

export function prepareNationalTrain(code, rawStops, shape, maxAnchorError = 750) {
  const track = prepareMotionTrack(shape);
  const anchors = [];
  for (let index = 0; shape.length >= 2 && index < rawStops.length; index++) {
    const { position, arrival } = rawStops[index];
    const previous = anchors.at(-1) ?? -Infinity;
    // A circular route can visit the same station twice. Match the two ends
    // near their respective endpoints and only search ahead along the route.
    let start = previous;
    let end = Infinity;
    if (index === 0 && distance(position, shape[0]) <= maxAnchorError) end = 2 * maxAnchorError;
    if (index === rawStops.length - 1 && distance(position, shape.at(-1)) <= maxAnchorError) {
      start = Math.max(start, track.length - 2 * maxAnchorError);
    }
    const { error, meters } = projectStation(position, shape, track.cumulative, maxAnchorError, start, end);
    if (error > maxAnchorError || inTrackGap(track, meters)) break;
    // Reject impossible detours while allowing for minute-rounded timetables.
    if (index && meters - previous > MAX_SERVICE_SPEED * (arrival - rawStops[index - 1].departure + 60)) break;
    anchors.push(meters);
  }
  if (anchors.length === rawStops.length) return prepareMotionTrain(code, rawStops, track, anchors);
  const fallback = prepareMotionTrack(rawStops.map(({ position }) => position));
  return { ...prepareMotionTrain(code, rawStops, fallback, fallback.cumulative), approximate: true };
}

// Sparse sections are shown as dashed connections, never as verified rails.
export function isTrackGap(a, b) {
  return distance(a, b) > MAX_TRACK_STEP;
}

export function inTrackGap(track, meters) {
  if (!track.gaps?.length) return false;
  return track.gaps.some(([start, end]) => start < meters && meters < end);
}

export function prepareMotionTrack(points) {
  const cumulative = trackDistances(points);
  const gaps = [];
  for (let i = 1; i < points.length; i++) {
    if (cumulative[i] - cumulative[i - 1] > MAX_TRACK_STEP) gaps.push([cumulative[i - 1], cumulative[i]]);
  }
  return { points, cumulative, length: cumulative.at(-1), gaps };
}

export function prepareMotionTrain(code, rawStops, track, meters) {
  const stops = rawStops.map(({ name, arrival, departure }, index) => ({
    station: name, arrival, departure, meters: meters[index],
  }));
  return {
    code, direction: 1, track, stops, approximate: false,
    start: stops[0].departure, end: stops.at(-1).arrival,
    journeys: stops.slice(1).map((stop, index) => (
      motionProfile(stop.meters - stops[index].meters, stop.arrival - stops[index].departure)
    )),
  };
}

export function prepareRailway(profile) {
  return {
    south: prepareTrack(profile.tracks.south, profile.stations),
    north: prepareTrack(profile.tracks.north, profile.stations),
  };
}

function timeToSeconds(value, dateOffset) {
  if (!value) return null;
  const [hours, minutes] = value.time.split(':').map(Number);
  return (dateOffset + value.dayOffset) * DAY_SECONDS + hours * 3600 + minutes * 60;
}

export function prepareTimetable(snapshot, railway) {
  const stationIndexes = new Map(Object.values(railway).map((track) => [
    track, new Map(track.stations.map((station) => [station.name, station])),
  ]));
  const trains = [];
  const excluded = [];
  for (const record of snapshot.trains) {
    const southbound = record.fromStationCode === 'VNP';
    const direction = southbound ? 1 : -1;
    const track = southbound ? railway.south : railway.north;
    const byName = stationIndexes.get(track);
    const offset = (Date.parse(record.originServiceDate) - Date.parse(snapshot.travelDate)) / 86400000;
    const stops = record.stops
      .filter(({ number }) => number >= record.fromStopNumber && number <= record.toStopNumber)
      .map((raw) => ({
        station: raw.station,
        meters: byName.get(raw.station)?.meters,
        arrival: timeToSeconds(raw.arrival, offset),
        departure: timeToSeconds(raw.departure, offset),
      }));
    const missing = stops.filter((stop) => stop.meters === undefined).map((stop) => stop.station);
    const inOrder = stops.every((stop, index) => index === 0
      || direction * (stop.meters - stops[index - 1].meters) > 0);
    const timed = stops.every((stop, index) => (
      (index === stops.length - 1 || Number.isFinite(stop.departure))
      && (index === 0 || (Number.isFinite(stop.arrival) && stop.arrival > stops[index - 1].departure))
      && (index === 0 || index === stops.length - 1 || stop.departure >= stop.arrival)
    ));
    if (stops.length < 2 || missing.length || !inOrder || !timed) {
      excluded.push({ code: record.trainCode, stations: missing });
      continue;
    }
    trains.push({
      id: `${snapshot.travelDate}/${record.trainNumber}`,
      code: record.trainCode,
      start: stops[0].departure,
      end: stops.at(-1).arrival,
      direction,
      track,
      stops,
      journeys: stops.slice(1).map((stop, index) => (
        motionProfile(Math.abs(stop.meters - stops[index].meters), stop.arrival - stops[index].departure)
      )),
    });
  }
  return { trains, excluded };
}

function segmentIndex(cumulative, target) {
  let low = 1;
  let high = cumulative.length - 1;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (cumulative[middle] < target) low = middle + 1;
    else high = middle;
  }
  return low;
}

export function positionAt(route, meters) {
  const { points, cumulative } = route;
  const target = Math.max(0, Math.min(route.length, meters));
  const index = segmentIndex(cumulative, target);
  const a = points[index - 1];
  const b = points[index];
  const span = cumulative[index] - cumulative[index - 1];
  const fraction = span ? (target - cumulative[index - 1]) / span : 0;
  return mix(a, b, fraction);
}

export function locate(track, meters, direction) {
  const current = positionAt(track, meters);
  const rear = positionAt(track, meters - 18 * direction);
  const ahead = positionAt(track, meters + 18 * direction);
  const east = (ahead[0] - rear[0]) * Math.cos(current[1] * RADIANS);
  const north = ahead[1] - rear[1];
  const bearing = (Math.atan2(east, north) / RADIANS + 360) % 360;
  return { position: current, bearing };
}

export function motionProfile(length, duration) {
  if (length === 0) return { length, duration, peak: 0, rampUp: 0, rampDown: 0 };
  const acceleration = 0.42;
  const braking = 0.58;
  const rampCoefficient = 1 / acceleration + 1 / braking;
  // Both cosine ramps average half the cruise speed. Solve for the speed
  // whose integrated distance reaches the next stop at its scheduled time.
  const discriminant = duration ** 2 - 2 * rampCoefficient * length;
  const average = length / duration;
  const nominal = discriminant >= 0 ? 2 * length / (duration + Math.sqrt(discriminant)) : 2 * average;
  const speedLimit = average < MAX_SERVICE_SPEED ? MAX_SERVICE_SPEED : average / 0.98;
  const peak = Math.min(nominal, speedLimit);
  const ramps = 2 * (duration - length / peak);
  const rampUp = ramps * braking / (acceleration + braking);
  return { length, duration, peak, rampUp, rampDown: ramps - rampUp };
}

function rampSample(peak, ramp, time) {
  const angle = Math.PI * time / ramp;
  return {
    traveled: peak / 2 * (time - ramp / Math.PI * Math.sin(angle)),
    speed: peak / 2 * (1 - Math.cos(angle)),
  };
}

export function motionAt(profile, seconds) {
  const { length, duration, peak, rampUp, rampDown } = profile;
  if (seconds <= 0) return { traveled: 0, speed: 0 };
  if (seconds >= duration) return { traveled: length, speed: 0 };
  if (seconds < rampUp) return rampSample(peak, rampUp, seconds);
  const remaining = duration - seconds;
  if (remaining < rampDown) {
    const braking = rampSample(peak, rampDown, remaining);
    return { traveled: length - braking.traveled, speed: braking.speed };
  }
  return { traveled: peak * (seconds - rampUp / 2), speed: peak };
}

export function stateAt(train, seconds) {
  if (seconds < train.start) return { status: 'waiting', meters: train.stops[0].meters, speed: 0, next: train.stops[0] };
  if (seconds >= train.end) return { status: 'arrived', meters: train.stops.at(-1).meters, speed: 0 };
  for (let index = 1; index < train.stops.length; index++) {
    const last = train.stops[index - 1];
    const next = train.stops[index];
    if (seconds < next.arrival) {
      const { traveled, speed } = motionAt(train.journeys[index - 1], seconds - last.departure);
      return { status: 'running', meters: last.meters + train.direction * traveled, speed, next };
    }
    if (seconds < next.departure) return { status: 'stopped', meters: next.meters, speed: 0, next };
  }
  return { status: 'arrived', meters: train.stops.at(-1).meters, speed: 0 };
}

export function beijingTime(epoch = Date.now()) {
  const local = new Date(epoch + 8 * 3600 * 1000);
  const date = local.toISOString().slice(0, 10);
  return { date, dayStart: Date.parse(date), seconds: (local.getTime() - Date.parse(date)) / 1000 };
}

export function clockTime(seconds, includeSeconds = false) {
  if (seconds === null || seconds === undefined) return '—';
  const dayTime = ((Math.floor(seconds) % DAY_SECONDS) + DAY_SECONDS) % DAY_SECONDS;
  const parts = [Math.floor(dayTime / 3600), Math.floor(dayTime / 60) % 60, dayTime % 60];
  return parts.slice(0, includeSeconds ? 3 : 2).map((value) => String(value).padStart(2, '0')).join(':');
}
