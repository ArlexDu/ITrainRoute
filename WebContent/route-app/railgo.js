import { prepareTimetable } from './simulation.js';

const endpoint = 'https://data.railgo.zenglingkun.cn/api/train/sts_query';
const directions = [['VNP', 'AOH'], ['AOH', 'VNP']];
const cacheKey = 'itrainroute:railgo:jinghu:v1';
const dayMs = 86400000;
const stopTime = /^([01]\d|2[0-3]):[0-5]\d$/;

function formatDate(time) {
  return new Date(time).toISOString().slice(0, 10);
}

function normalizeTrain(row, from, to, dayStart) {
  if (!Array.isArray(row.timetable) || !Array.isArray(row.rundays)
    || !Number.isInteger(row.fromPos) || !Number.isInteger(row.toPos)) return null;
  const fromStop = row.timetable[row.fromPos];
  const toStop = row.timetable[row.toPos];
  if (fromStop?.stationTelecode !== from || toStop?.stationTelecode !== to
    || row.toPos <= row.fromPos || !Number.isInteger(fromStop.day)) return null;

  const originServiceDate = formatDate(dayStart - fromStop.day * dayMs);
  if (!row.rundays.includes(originServiceDate.replaceAll('-', ''))) return null;
  const trainCode = fromStop.trainCode || row.number;
  // Validate the display value without tying supported services to a prefix list.
  if (typeof trainCode !== 'string' || !/^[A-Z]*\d+(?:\/[A-Z]*\d+)*$/.test(trainCode)) return null;

  const stops = row.timetable.slice(row.fromPos, row.toPos + 1).map((stop, index, corridor) => ({
    number: index + 1,
    station: stop.station,
    arrival: index > 0 && stopTime.test(stop.arrive) ? { time: stop.arrive, dayOffset: stop.day } : null,
    departure: index < corridor.length - 1 && stopTime.test(stop.depart)
      ? { time: stop.depart, dayOffset: stop.day }
      : null,
  }));
  return {
    trainCode, trainNumber: `${from}-${trainCode}`, originServiceDate,
    fromStationCode: from, fromStopNumber: 1, toStopNumber: stops.length, stops,
  };
}

export async function fetchRailGoDay(dayStart, railway) {
  const travelDate = formatDate(dayStart);
  const groups = await Promise.all(directions.map(async ([from, to]) => {
    const query = new URLSearchParams({ from, to, date: travelDate.replaceAll('-', ''), city: 'false' });
    const response = await fetch(`${endpoint}?${query}`, {
      credentials: 'omit',
      signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) throw new Error(`RailGo ${response.status} (${from}–${to})`);
    const rows = await response.json();
    if (!Array.isArray(rows)) throw new Error('Unexpected RailGo timetable format');

    const candidates = rows.map((row) => normalizeTrain(row, from, to, dayStart)).filter(Boolean);
    const { trains } = prepareTimetable({ travelDate, trains: candidates }, railway);
    if (!trains.length) throw new Error(`RailGo returned no usable Jinghu trains (${from}–${to}, ${travelDate})`);
    const ids = new Set(trains.map(({ id }) => id));
    return [...new Map(candidates.filter(({ trainNumber }) => ids.has(`${travelDate}/${trainNumber}`))
      .map((train) => [train.trainNumber, train])).values()];
  }));
  return { travelDate, trains: groups.flat() };
}

export function readRailGoCache() {
  try {
    const saved = JSON.parse(localStorage.getItem(cacheKey));
    if (Array.isArray(saved?.snapshots) && Number.isFinite(saved.refreshedAt)) return saved;
  } catch (error) {
    console.warn('RailGo cache could not be read', error);
  }
  return { refreshedAt: 0, snapshots: [] };
}

export function saveRailGoCache(refreshedAt, snapshots) {
  try {
    localStorage.setItem(cacheKey, JSON.stringify({ refreshedAt, snapshots }));
  } catch (error) {
    console.warn('RailGo cache could not be saved', error);
  }
}
