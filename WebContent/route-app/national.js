import trainIcon from 'lucide/icons/train-front.svg?raw';
import searchIcon from 'lucide/icons/search.svg?raw';
import clockIcon from 'lucide/icons/clock-3.svg?raw';
import { createRailMap } from './rail-map.js';
import { beijingTime, clockTime, inTrackGap, locate, positionAt, prepareNationalTrain, stateAt } from './simulation.js';
import { activeNationalServices, loadNationalRoutes, openNationalFeed } from './national-data.js';
import './style.css';

const $ = (selector) => document.querySelector(selector);
$('#app').innerHTML = `
  <header class="topbar">
    <div class="brand"><span class="brand-mark">${trainIcon}</span><span>ITrainRoute<small>全国铁路</small></span></div>
    <div class="header-meta">
      <a class="scope-link" href="./JingHuHighTrain.html">京沪高铁</a>
      <div class="beijing-clock">${clockIcon}<div><strong id="national-clock"></strong><small>北京时间 UTC+8</small></div></div>
    </div>
  </header>
  <main class="workspace">
    <aside class="sidebar">
      <section class="route-summary">
        <h1>全国铁路</h1>
        <p class="service-count"><strong id="national-count">—</strong> 趟在途 · 时刻表模拟</p>
        <p id="national-notice" class="data-notice" role="status">正在载入全国时刻表…</p>
      </section>
      <section class="train-browser" aria-label="全国列车和到站查询">
        <label class="search">${searchIcon}<input id="national-search" type="search" placeholder="输入车站，如广州南"
          autocomplete="off" aria-label="搜索全国车站" disabled></label>
        <div id="national-options" class="station-options" hidden></div>
        <div class="browser-heading"><h2 id="national-title">当前在途</h2><span id="national-summary"></span></div>
        <div id="national-list" class="train-list"></div>
      </section>
      <div class="sidebar-source">
        <a href="https://github.com/wensimehrp/chinese-railway-gtfs" target="_blank" rel="noopener noreferrer">中国铁路 GTFS · CC BY 4.0</a>
        <span id="national-version"></span>
      </div>
    </aside>
    <section class="map-panel" aria-label="全国铁路地图">
      <div id="map"></div>
      <div id="national-map-error" class="map-error" hidden>当前浏览器无法初始化地图。到站查询仍可使用。</div>
      <div class="map-view"><button id="national-overview" type="button">全国总览</button></div>
      <div class="map-legend national-map-legend" id="national-legend" hidden><span><i></i>客运铁路</span><span><i></i>选中车次线路</span><span><i></i>在途列车</span></div>
      <section class="selected-card" id="national-selected" aria-label="当前选中车次" hidden>
        <div class="selected-heading">
          <span class="selected-symbol">${trainIcon}</span>
          <div><strong id="national-code"></strong><span id="national-direction"></span></div>
          <span id="national-status" class="status"></span>
        </div>
        <div class="selected-next" id="national-next"></div>
        <p id="national-shape-note" class="national-shape-note" hidden></p>
        <div class="follow-metrics">
          <div><span>模拟时速</span><strong><span id="national-speed">0</span> <small>km/h</small></strong></div>
        </div>
        <div class="selected-actions">
          <button id="national-toggle-stops" type="button" aria-expanded="false" aria-controls="train-stops">停站时刻</button>
          <button id="national-follow" class="follow-button" type="button" aria-pressed="false">跟车</button>
        </div>
        <div id="train-stops" hidden></div>
      </section>
    </section>
  </main>`;

const search = $('#national-search');
const options = $('#national-options');
const list = $('#national-list');
const notice = $('#national-notice');
const statuses = { waiting: '未发车', running: '运行中', stopped: '停站中', arrived: '已到达' };
const terminal = ({ stops }) => stops.at(-1).name;
const timeLabel = (seconds) => seconds >= 86400 ? `次日 ${clockTime(seconds)}` : clockTime(seconds);
const stopTimeLabel = (seconds) => seconds >= 86400
  ? `第${Math.floor(seconds / 86400) + 1}天 ${clockTime(seconds)}`
  : clockTime(seconds);
function text(selector, value) {
  const element = $(selector);
  if (element.textContent !== String(value)) element.textContent = value;
}

let feed;
let railMap;
let cacheDay;
let services;
let selected;
let selectedTrain;
let selectionRequest = 0;
let following = false;
let boardSignature;
let stationsByName;
let fleet = new Map();
let routesReady;
let fleetAvailable;

function releaseFollow() {
  following = false;
  railMap?.release();
  $('#national-follow').setAttribute('aria-pressed', 'false');
  text('#national-follow', '跟车');
}

function renderBoard(now) {
  const query = search.value.trim().replace(/站$/, '');
  const names = query ? [...stationsByName.keys()].filter((name) => name.includes(query)) : [];
  const station = stationsByName.has(query) ? query : names.length === 1 ? names[0] : null;
  const active = activeNationalServices(services, now.seconds);
  text('#national-count', active.length);
  if (fleetAvailable) {
    const mapped = active.filter(({ trip, offset }) => {
      const train = fleet.get(trip.id);
      return train && (!train.track.gaps.length || !inTrackGap(train.track, stateAt(train, now.seconds - offset).meters));
    }).length;
    notice.hidden = mapped === active.length && services.hasToday;
    if (services.hasToday) notice.textContent = mapped === active.length ? '' : `地图显示 ${mapped} 趟已匹配线路的车次`;
  }
  const rows = station
    ? stationsByName.get(station).flatMap(({ id }) => services.byStation.get(id) ?? [])
      .filter(({ arrival }) => arrival >= now.seconds && arrival <= now.seconds + 90 * 60)
      .sort((a, b) => a.arrival - b.arrival)
    : query ? [] : active.sort((a, b) => b.start - a.start).slice(0, 30).map((entry) => ({ entry }));
  const signature = JSON.stringify([query, selected?.id, rows.map(({ entry, arrival }) => [entry.id, arrival])]);
  if (signature === boardSignature) return;
  boardSignature = signature;

  options.hidden = Boolean(station) || names.length < 2;
  if (!options.hidden) {
    options.replaceChildren(...names.slice(0, 12).map((name) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = name;
      button.addEventListener('click', () => { search.value = name; update(); });
      return button;
    }));
  }
  text('#national-title', station ? `${station} · 计划到达` : query ? '到站查询' : '当前在途');
  text('#national-summary', station ? '未来 90 分钟' : !query && active.length > 30 ? '显示最近发车的 30 趟' : '');
  const focusedId = list.contains(document.activeElement) ? document.activeElement.dataset.train : null;
  list.replaceChildren(...rows.map(({ entry, arrival }) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'train-row';
    button.dataset.train = entry.id;
    button.setAttribute('aria-pressed', String(entry.id === selected?.id));
    button.innerHTML = `<span class="row-icon south">${trainIcon}</span>
      <span class="row-info"><strong></strong><small></small></span><strong class="row-time"></strong>`;
    button.querySelector('.row-info strong').textContent = entry.trip.code;
    button.querySelector('.row-info small').textContent = `往${terminal(entry.trip)}`;
    button.querySelector('.row-time').textContent = arrival === undefined ? '在途' : `${timeLabel(arrival)} 到`;
    button.addEventListener('click', () => selectTrain(entry));
    return button;
  }));
  if (focusedId) [...list.children].find((button) => button.dataset.train === focusedId)?.focus({ preventScroll: true });
  if (!rows.length) {
    const empty = document.createElement('p');
    empty.className = 'empty';
    empty.textContent = station ? '未来 90 分钟暂无计划到站车次'
      : !options.hidden ? '请选择车站' : query ? '未找到该车站' : '当前没有已发车的车次';
    list.append(empty);
  }
}

function renderStops() {
  const content = $('#train-stops');
  content.innerHTML = '<table><thead><tr><th>经停车站</th><th>到达</th><th>出发</th></tr></thead><tbody></tbody></table>';
  const body = content.querySelector('tbody');
  for (const stop of selectedTrain.stops) {
    const row = body.insertRow();
    for (const value of [stop.station, stopTimeLabel(stop.arrival), stopTimeLabel(stop.departure)]) {
      row.insertCell().textContent = value;
    }
  }
}

function update(now = beijingTime()) {
  text('#national-clock', clockTime(now.seconds, true));
  if (!feed) return;
  if (cacheDay !== now.dayStart) {
    cacheDay = now.dayStart;
    services = feed.services(cacheDay);
    if (selected) {
      const current = services.entries.find(({ id }) => id === selected.id);
      if (current) selected = current;
      else {
        selected = null;
        selectedTrain = null;
        $('#national-selected').hidden = true;
        railMap?.setRoute([]);
        railMap?.updateSelected(null);
        releaseFollow();
      }
    }
  }
  const message = !services.hasToday ? '该 GTFS 快照暂无今天的始发班次，仍可查询有记录的跨日车次。'
    : fleetAvailable === false ? '未载入全国列车线路，可重新导入 GTFS 快照。'
      : railMap && !fleetAvailable ? '正在载入全国铁路线路…' : '';
  notice.hidden = !message;
  notice.textContent = message;
  renderBoard(now);
  updateFleet(now);
  updateTrain(now);
}

function updateFleet(now) {
  if (!railMap || !services || cacheDay !== now.dayStart) return;
  const points = [];
  for (const entry of activeNationalServices(services, now.seconds)) {
    const train = fleet.get(entry.trip.id);
    if (!train || (selected?.id === entry.id && selectedTrain && !selectedTrain.approximate)) continue;
    const { meters } = stateAt(train, now.seconds - entry.offset);
    if (inTrackGap(train.track, meters)) continue;
    points.push({ id: entry.id, direction: 1, position: positionAt(train.track, meters) });
  }
  railMap.updateTrains(points);
}

function updateTrain(now) {
  if (!selectedTrain || !selected) return;
  const state = stateAt(selectedTrain, now.seconds - selected.offset);
  text('#national-status', statuses[state.status]);
  $('#national-status').dataset.status = state.status;
  const active = state.status === 'running' || state.status === 'stopped';
  const gap = inTrackGap(selectedTrain.track, state.meters);
  const canFollow = Boolean(active && railMap && !selectedTrain.approximate);
  const note = selectedTrain.approximate ? '缺少可匹配的线路，无法在地图上跟车。虚线为站间连线。'
    : gap ? '当前区段缺少轨道数据，驶出虚线区段后恢复定位。'
      : selectedTrain.track.gaps.length ? '虚线区段缺少轨道数据，途经时将暂停定位。' : '';
  $('#national-shape-note').hidden = !note;
  text('#national-shape-note', note);
  text('#national-speed', selectedTrain.approximate || gap ? '—' : Math.round(state.speed * 3.6));
  $('#national-follow').disabled = !canFollow || (gap && !following);
  const plan = state.status === 'waiting' || state.status === 'stopped' ? state.next.departure : state.next?.arrival;
  text('#national-next', state.next
    ? `${state.next.station} ${timeLabel(plan + selected.offset)} ${state.status === 'waiting' || state.status === 'stopped' ? '发车' : '到达'}`
    : `${terminal(selected.trip)} ${timeLabel(selected.end)} 到达`);
  if (!canFollow && following) releaseFollow();
  railMap?.updateSelected(canFollow && !gap ? {
    code: selected.trip.code, active: true, pose: locate(selectedTrain.track, state.meters, 1),
  } : null);
}

function follow() {
  if (!railMap || !selectedTrain || !selected || selectedTrain.approximate) return;
  const state = stateAt(selectedTrain, beijingTime().seconds - selected.offset);
  if ((state.status !== 'running' && state.status !== 'stopped') || inTrackGap(selectedTrain.track, state.meters)) return;
  following = true;
  $('#national-follow').setAttribute('aria-pressed', 'true');
  text('#national-follow', '退出跟车');
  railMap.follow(locate(selectedTrain.track, state.meters, 1));
}

async function selectTrain(entry, showFullRoute = false) {
  if (selected?.id === entry.id && selectedTrain) {
    if (showFullRoute) {
      releaseFollow();
      railMap?.focusRoute(selectedTrain.track.points);
    } else follow();
    return;
  }
  const request = ++selectionRequest;
  selected = entry;
  selectedTrain = null;
  releaseFollow();
  $('#national-selected').hidden = false;
  $('#national-shape-note').hidden = true;
  $('#train-stops').hidden = true;
  $('#national-toggle-stops').setAttribute('aria-expanded', 'false');
  $('#national-toggle-stops').disabled = true;
  $('#national-follow').disabled = true;
  text('#national-code', entry.trip.code);
  text('#national-direction', `往${terminal(entry.trip)}`);
  text('#national-status', '加载中');
  text('#national-speed', '—');
  text('#national-next', '正在匹配线路几何…');
  railMap?.setRoute([]);
  railMap?.updateSelected(null);
  update();
  await routesReady;
  if (request !== selectionRequest || selected?.id !== entry.id) return;
  selectedTrain = fleet.get(entry.trip.id) ?? prepareNationalTrain(entry.trip.code, entry.trip.stops, []);
  const routeStops = selectedTrain.stops.map(({ station, meters }) => ({
    name: station,
    position: positionAt(selectedTrain.track, meters),
  }));
  railMap?.setRoute(selectedTrain.track.points, selectedTrain.approximate, routeStops);
  $('#national-toggle-stops').disabled = false;
  renderStops();
  update();
  if (showFullRoute || $('#national-follow').disabled) railMap?.focusRoute(selectedTrain.track.points);
  else follow();
}

search.addEventListener('input', () => update());
$('#national-overview').addEventListener('click', () => { releaseFollow(); railMap?.overview(); });
$('#national-follow').addEventListener('click', () => { if (following) releaseFollow(); else follow(); });
$('#national-toggle-stops').addEventListener('click', () => {
  const stops = $('#train-stops');
  stops.hidden = !stops.hidden;
  $('#national-toggle-stops').setAttribute('aria-expanded', String(!stops.hidden));
});
setInterval(update, 1000);
update();
let lastFrame = 0;
let lastFleetFrame = 0;
function animate(timestamp) {
  if (railMap && fleet.size && timestamp - lastFleetFrame >= 250) {
    lastFleetFrame = timestamp;
    updateFleet(beijingTime());
  }
  if (selectedTrain && timestamp - lastFrame >= 66) {
    lastFrame = timestamp;
    const now = beijingTime();
    if (cacheDay === now.dayStart) updateTrain(now);
  }
  requestAnimationFrame(animate);
}
requestAnimationFrame(animate);

async function init() {
  try {
    feed = await openNationalFeed();
    stationsByName = new Map();
    for (const station of feed.stations) {
      if (!stationsByName.has(station.name)) stationsByName.set(station.name, []);
      stationsByName.get(station.name).push(station);
    }
    text('#national-version', `快照 ${feed.version.replace(/^(\d{4})(\d{2})(\d{2})$/, '$1-$2-$3')}`);
    search.disabled = false;
    try {
      railMap = createRailMap($('#map'), null, (id) => {
        const entry = services?.entries.find((service) => service.id === id);
        if (entry) void selectTrain(entry, true);
      }, releaseFollow, feed.stations);
    } catch (error) {
      console.warn('Map initialization failed', error);
      $('#national-map-error').hidden = false;
      $('#national-overview').disabled = true;
    }
    update();
    if (railMap) {
      routesReady = loadNationalRoutes(feed).then(({ network, fleet: trains }) => {
        railMap.setNetwork(network);
        fleet = trains;
        fleetAvailable = true;
        $('#national-legend').hidden = false;
      }).catch((error) => {
        fleetAvailable = false;
        console.warn('National railway geometry unavailable', error);
      }).finally(() => update());
    }
  } catch (error) {
    console.error(error);
    notice.textContent = '全国时刻表尚未导入或暂时不可读取。';
  }
}
void init();
