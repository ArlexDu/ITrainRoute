import profile from './jinghu-track-profile.json';
import trainIcon from 'lucide/icons/train-front.svg?raw';
import routeIcon from 'lucide/icons/route.svg?raw';
import targetIcon from 'lucide/icons/locate-fixed.svg?raw';
import searchIcon from 'lucide/icons/search.svg?raw';
import plusIcon from 'lucide/icons/plus.svg?raw';
import minusIcon from 'lucide/icons/minus.svg?raw';
import arrowIcon from 'lucide/icons/arrow-right.svg?raw';
import clockIcon from 'lucide/icons/clock-3.svg?raw';
import { beijingTime, clockTime, locate, prepareRailway, prepareTimetable, stateAt } from './simulation.js';
import { createRailMap } from './rail-map.js';
import { fetchRailGoDay, readRailGoCache, saveRailGoCache } from './railgo.js';
import './style.css';

const cache = readRailGoCache();
const snapshots = new Map(cache.snapshots.map((snapshot) => [snapshot.travelDate, snapshot]));
const dayMs = 86400000;
const weekMs = 7 * dayMs;
const railway = prepareRailway(profile);
const stations = railway.south.stations.map(({ name }) => name);
const arrivalsWindow = 90 * 60;
const statusText = { waiting: '未发车', running: '运行中', stopped: '停站中', arrived: '已到达' };
const directionText = (train) => train.direction === 1 ? '往上海虹桥' : '往北京南';
const isInService = ({ status }) => status === 'running' || status === 'stopped';

const app = document.querySelector('#app');
app.innerHTML = `
  <header class="topbar">
    <div class="brand"><span class="brand-mark">${trainIcon}</span><span>ITrainRoute<small>京沪高铁</small></span></div>
    <div class="header-meta">
      <a class="scope-link" href="./NationalRail.html">全国铁路</a>
      <span class="snapshot-date" id="board-date"></span>
      <div class="beijing-clock">${clockIcon}<div><strong id="clock"></strong><small>北京时间 UTC+8</small></div></div>
    </div>
  </header>
  <main class="workspace">
    <aside class="sidebar">
      <section class="route-summary">
        <h1>京沪高铁</h1>
        <p class="endpoints"><span>北京南</span>${arrowIcon}<span>上海虹桥</span></p>
        <p class="service-count"><strong id="active-count">0</strong> 趟在途</p>
        <p id="data-notice" class="data-notice" hidden>当天时刻表暂缺</p>
      </section>
      <section class="train-browser" aria-label="列车动态和到站查询">
        <label class="search">${searchIcon}<input id="search" type="search" autocomplete="off"
          placeholder="输入车站，如南京南" aria-label="搜索到站车次"></label>
        <div id="station-options" class="station-options" hidden></div>
        <div class="browser-heading"><h2 id="board-title">当前在途</h2><span id="results-count"></span></div>
        <div id="train-list" class="train-list"></div>
      </section>
      <div class="sidebar-source">
        <a href="https://api.railgo.dev/" target="_blank" rel="noopener noreferrer">时刻表数据来自 RailGo</a>
        <span>按时刻表模拟</span>
      </div>
    </aside>
    <section class="map-panel" aria-label="京沪高铁地图">
      <div id="map"></div>
      <div id="map-error" class="map-error" hidden>当前浏览器无法初始化地图。到站查询仍可使用。</div>
      <div class="map-view" aria-label="地图视角">
        <button id="overview" type="button">${routeIcon} 线路总览</button>
      </div>
      <div class="map-tools" aria-label="地图控件">
        <button id="zoom-in" type="button" aria-label="放大">${plusIcon}</button>
        <button id="zoom-out" type="button" aria-label="缩小">${minusIcon}</button>
      </div>
      <div class="map-legend"><span><i></i>京沪高铁</span><span><i></i>往上海</span><span><i></i>往北京</span></div>
      <section class="selected-card" id="selected-card" aria-label="当前选中车次" hidden>
        <div class="selected-heading">
          <span class="selected-symbol">${trainIcon}</span>
          <div><strong id="selected-code"></strong><span id="selected-direction"></span></div>
          <span id="selected-status" class="status"></span>
        </div>
        <div id="selected-next" class="selected-next"></div>
        <div id="follow-metrics" class="follow-metrics" hidden>
          <div><span>模拟时速</span><strong><span id="follow-speed">0</span> <small>km/h</small></strong></div>
          <div><span>已行驶</span><strong><span id="follow-distance">0.0</span> <small>km</small></strong></div>
        </div>
        <div class="selected-actions">
          <button id="toggle-stops" type="button" aria-expanded="false" aria-controls="train-stops">停站时刻</button>
          <button id="follow" class="follow-button" type="button" aria-pressed="false">${targetIcon} <span>跟车</span></button>
        </div>
        <div id="train-stops" hidden></div>
      </section>
    </section>
  </main>`;

const $ = (selector) => document.querySelector(selector);
const list = $('#train-list');
const search = $('#search');
const followButton = $('#follow');
const prepared = new Map();
let dayStart;
let services = [];
let selectedId;
let following = false;
let detailsOpen = false;
let listSignature;
let railMap;
let refreshedAt = cache.refreshedAt;
let nextRefreshAttempt = 0;
let refreshStatus = '正在读取 RailGo 时刻表…';
try {
  railMap = createRailMap($('#map'), railway, (id) => selectTrain(id, false), releaseFollow);
} catch (error) {
  console.error(error);
  $('#map-error').hidden = false;
  for (const id of ['overview', 'zoom-in', 'zoom-out', 'follow']) $('#' + id).disabled = true;
}

function setText(selector, value) {
  const element = $(selector);
  if (element.textContent !== String(value)) element.textContent = value;
}

function updateServiceDay(now) {
  if (dayStart === now.dayStart) return;
  dayStart = now.dayStart;
  services = [];
  for (const relativeDay of [-1, 0, 1]) {
    const date = new Date(dayStart + relativeDay * dayMs).toISOString().slice(0, 10);
    const snapshot = snapshots.get(date);
    if (!snapshot) continue;
    if (!prepared.has(date)) prepared.set(date, prepareTimetable(snapshot, railway).trains);
    for (const train of prepared.get(date)) services.push({ train, offset: relativeDay * 86400 });
  }
  $('#data-notice').hidden = snapshots.has(now.date);
  setText('#data-notice', refreshStatus);
  setText('#board-date', now.date);
}

async function refreshTimetable() {
  const now = beijingTime();
  const time = Date.now();
  if (time < nextRefreshAttempt || (snapshots.has(now.date) && time - refreshedAt < weekMs)) return;
  nextRefreshAttempt = Infinity;
  refreshStatus = '正在读取 RailGo 时刻表…';
  dayStart = undefined;
  render();

  const currentBatch = [];
  try {
    // Prioritize today, then include adjacent days for trains and arrivals around midnight.
    for (const relativeDay of [0, -1, 1, 2, 3, 4, 5, 6, 7]) {
      const snapshot = await fetchRailGoDay(now.dayStart + relativeDay * dayMs, railway);
      snapshots.set(snapshot.travelDate, snapshot);
      prepared.delete(snapshot.travelDate);
      dayStart = undefined;
      currentBatch.push(snapshot);
      render();
    }
    refreshedAt = time;
    snapshots.clear();
    for (const snapshot of currentBatch) snapshots.set(snapshot.travelDate, snapshot);
    prepared.clear();
  } catch (error) {
    refreshStatus = 'RailGo 暂时无法提供当天时刻表';
    console.warn('RailGo timetable refresh failed', error);
  } finally {
    saveRailGoCache(refreshedAt, [...snapshots.values()]);
    nextRefreshAttempt = Date.now() + 60 * 60 * 1000;
    dayStart = undefined;
    render();
  }
}

function getEntries(now) {
  updateServiceDay(now);
  return services.map(({ train, offset }) => ({ train, offset, state: stateAt(train, now.seconds - offset) }));
}

function nextArrivals(entries, station, seconds) {
  return entries.flatMap((entry) => {
    const stop = entry.train.stops.find((item) => item.station === station && item.arrival !== null);
    if (!stop) return [];
    const arrival = stop.arrival + entry.offset;
    const remaining = arrival - seconds;
    return remaining >= 0 && remaining <= arrivalsWindow ? [{ ...entry, arrival, remaining }] : [];
  }).sort((a, b) => a.arrival - b.arrival);
}

function renderBoard(entries, active, now) {
  const query = search.value.trim().replace(/站$/, '');
  const matches = query ? stations.filter((name) => name.includes(query)) : [];
  const station = matches.includes(query) ? query : matches.length === 1 ? matches[0] : null;
  const options = $('#station-options');
  const showOptions = query && !station && matches.length > 1;
  options.hidden = !showOptions;

  const rows = station ? nextArrivals(entries, station, now.seconds)
    : query ? [] : active;
  const signature = JSON.stringify([
    query, selectedId, rows.map(({ train, state, arrival, remaining }) => (
      [train.id, state.status, arrival, Math.ceil((remaining ?? 0) / 60)]
    )),
  ]);
  if (signature === listSignature) return;
  listSignature = signature;
  if (showOptions) options.innerHTML = matches.map((name) => (
    `<button type="button" data-station="${name}">${name}</button>`
  )).join('');
  setText('#board-title', station ? `${station} · 即将到达` : query ? '到站查询' : '当前在途');
  setText('#results-count', station ? '未来 90 分钟' : query ? '' : `${rows.length} 趟`);
  if (!rows.length) {
    const empty = station ? '未来 90 分钟暂无计划到站车次'
      : showOptions ? '请选择具体车站' : query ? '未找到京沪沿线车站'
      : '当前没有在途车次';
    list.innerHTML = `<p class="empty">${empty}</p>`;
    return;
  }

  const focusedId = list.contains(document.activeElement) ? document.activeElement.dataset.train : undefined;
  list.innerHTML = rows.map(({ train, offset, state, arrival, remaining }) => `
    <button class="train-row" type="button" data-train="${train.id}" aria-pressed="${train.id === selectedId}">
      <span class="row-icon ${train.direction === 1 ? 'south' : 'north'}">${trainIcon}</span>
      <span class="row-info"><strong>${train.code}</strong><small>${directionText(train)}</small></span>
      <span class="row-time">
        <strong>${station ? `${arrival >= 86400 ? '次日 ' : ''}${clockTime(arrival)} 到` : statusText[state.status]}</strong>
        <small>${station ? (remaining <= 60 ? '1 分钟内' : `约 ${Math.ceil(remaining / 60)} 分钟`)
          : (state.next?.arrival == null ? '' : `${state.next.station} ${clockTime(state.next.arrival + offset)}`)}</small>
      </span>
    </button>`).join('');
  if (focusedId) list.querySelector(`[data-train="${CSS.escape(focusedId)}"]`)?.focus({ preventScroll: true });
}

function renderStops(train) {
  const stops = $('#train-stops');
  stops.hidden = !detailsOpen || !train;
  $('#toggle-stops').setAttribute('aria-expanded', !stops.hidden);
  if (stops.hidden) return;
  stops.innerHTML = `<table><thead><tr><th>经停车站</th><th>到达</th><th>出发</th></tr></thead><tbody>
    ${train.stops.map((stop) => `<tr><td>${stop.station}</td><td>${clockTime(stop.arrival)}</td><td>${clockTime(stop.departure)}</td></tr>`).join('')}
    </tbody></table>`;
}

function updateFollowButton() {
  followButton.setAttribute('aria-pressed', following);
  followButton.querySelector('span').textContent = following ? '退出跟车' : '跟车';
  $('#follow-metrics').hidden = !following;
}

function selectTrain(id, startFollowing) {
  const now = beijingTime();
  const entry = getEntries(now).find(({ train }) => train.id === id);
  if (!entry) return;
  selectedId = id;
  if ((startFollowing || following) && railMap) {
    following = true;
    railMap.follow(locate(entry.train.track, entry.state.meters, entry.train.direction));
  }
  renderStops(entry.train);
  render(now);
}

function releaseFollow() {
  following = false;
  railMap?.release();
  render();
}

function renderSelection(entry) {
  $('#selected-card').hidden = !entry;
  updateFollowButton();
  if (!entry) return;
  const { train, state } = entry;
  const next = state.next;
  setText('#selected-code', train.code);
  setText('#selected-direction', directionText(train));
  $('#selected-status').dataset.status = state.status;
  setText('#selected-status', statusText[state.status]);
  setText('#selected-next', state.status === 'waiting' ? `${next.station} ${clockTime(train.start)} 发车`
    : state.status === 'stopped' ? `${next.station} 停站 · ${clockTime(next.departure)} 发车`
    : state.status === 'arrived' ? `${train.stops.at(-1).station} ${clockTime(train.end)} 到达`
    : `下一站 ${next.station} · ${clockTime(next.arrival)} 到达`);
  if (following) {
    setText('#follow-speed', Math.round(state.speed * 3.6));
    setText('#follow-distance', (Math.abs(state.meters - train.stops[0].meters) / 1000).toFixed(1));
  }
}

function render(now = beijingTime()) {
  const entries = getEntries(now);
  const active = entries.filter(({ state }) => isInService(state))
    .sort((a, b) => a.train.start + a.offset - b.train.start - b.offset);
  let selected = entries.find(({ train }) => train.id === selectedId);
  if (!selected || (!following && !isInService(selected.state))) {
    selected = active.find(({ state }) => state.status === 'running') ?? active[0];
    if (selectedId !== selected?.train.id) {
      selectedId = selected?.train.id;
      following = false;
      railMap?.release();
      renderStops(selected?.train);
    }
  }
  setText('#clock', clockTime(now.seconds, true));
  setText('#active-count', active.length);
  renderBoard(entries, active, now);
  renderSelection(selected);
  const others = active.filter(({ train }) => train.id !== selectedId).map(({ train, state }) => ({
    id: train.id, direction: train.direction, position: locate(train.track, state.meters, train.direction).position,
  }));
  railMap?.update(others, selected && {
    code: selected.train.code, active: isInService(selected.state),
    pose: locate(selected.train.track, selected.state.meters, selected.train.direction),
  });
}

search.addEventListener('input', () => render());
$('#station-options').addEventListener('click', (event) => {
  const station = event.target.closest('[data-station]')?.dataset.station;
  if (!station) return;
  search.value = station;
  render();
});
list.addEventListener('click', (event) => selectTrain(event.target.closest('[data-train]')?.dataset.train, true));
$('#toggle-stops').addEventListener('click', () => {
  detailsOpen = !detailsOpen;
  renderStops(services.find(({ train }) => train.id === selectedId)?.train);
});
followButton.addEventListener('click', () => {
  if (following) releaseFollow();
  else selectTrain(selectedId, true);
});
$('#overview').addEventListener('click', () => {
  following = false;
  railMap?.overview();
  render();
});
$('#zoom-in').addEventListener('click', () => railMap?.zoom(1));
$('#zoom-out').addEventListener('click', () => railMap?.zoom(-1));

let lastFrame = -Infinity;
function tick(timestamp) {
  if (timestamp - lastFrame >= 66) {
    lastFrame = timestamp;
    render();
  }
  requestAnimationFrame(tick);
}
render();
void refreshTimetable();
setInterval(refreshTimetable, 60000);
requestAnimationFrame(tick);
