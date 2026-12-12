import maplibregl from 'maplibre-gl';
import 'maplibre-gl/dist/maplibre-gl.css';
import { isTrackGap } from './simulation.js';

const FOLLOW_ZOOM = 12;
const ROUTE_COLOR = '#47e3c4';
const point = (coordinates, properties) => ({
  type: 'Feature', geometry: { type: 'Point', coordinates }, properties,
});
const collection = (features = []) => ({ type: 'FeatureCollection', features });
const baseLayer = (id, type, sourceLayer, paint, extra = {}) => ({
  id, type, source: 'basemap', 'source-layer': sourceLayer, paint, ...extra,
});

function mapStyle(showRail) {
  return {
    version: 8,
    glyphs: 'https://tiles.openfreemap.org/fonts/{fontstack}/{range}.pbf',
    sources: {
      basemap: {
        type: 'vector', url: 'https://tiles.openfreemap.org/planet',
        attribution: '<a href="https://openfreemap.org/">OpenFreeMap</a> © <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
      },
      relief: {
        type: 'raster', tileSize: 256, maxzoom: 6,
        tiles: ['https://tiles.openfreemap.org/natural_earth/ne2sr/{z}/{x}/{y}.png'],
      },
    },
    layers: [
      { id: 'background', type: 'background', paint: { 'background-color': '#1c3042' } },
      { id: 'relief', type: 'raster', source: 'relief', paint: {
        'raster-opacity': 0.47, 'raster-saturation': -0.87, 'raster-brightness-max': 0.59,
      } },
      baseLayer('water', 'fill', 'water', { 'fill-color': '#0c1b32', 'fill-opacity': 0.94 }),
      baseLayer('nature', 'fill', 'landcover', { 'fill-color': '#223843', 'fill-opacity': 0.35 }, { minzoom: 7 }),
      baseLayer('urban', 'fill', 'landuse', { 'fill-color': '#334352', 'fill-opacity': 0.45 }, { minzoom: 8 }),
      baseLayer('waterways', 'line', 'waterway', { 'line-color': '#42677d', 'line-opacity': 0.5 }, { minzoom: 6 }),
      baseLayer('roads', 'line', 'transportation', {
        'line-color': '#5b6673', 'line-opacity': 0.4,
        'line-width': ['interpolate', ['linear'], ['zoom'], 6, 0.45, 15, 1.7],
      }, { filter: ['match', ['get', 'class'], ['motorway', 'trunk', 'primary', 'secondary'], true, false] }),
      baseLayer('local-roads', 'line', 'transportation', {
        'line-color': '#687c86', 'line-opacity': 0.5,
        'line-width': ['interpolate', ['linear'], ['zoom'], 11, 0.25, 17, 2.1],
      }, { minzoom: 11, filter: ['match', ['get', 'class'], ['tertiary', 'minor', 'service', 'track'], true, false] }),
      ...(showRail ? [baseLayer('basemap-rail', 'line', 'transportation', {
        'line-color': '#8297ab', 'line-opacity': 0.65,
        'line-width': ['interpolate', ['linear'], ['zoom'], 5, 0.6, 14, 1.8],
      }, { filter: ['==', ['get', 'class'], 'rail'] })] : []),
    ],
  };
}

const majorStations = new Set(['北京南', '天津南', '济南西', '徐州东', '蚌埠南', '南京南', '苏州北', '上海虹桥']);

export function createRailMap(container, railway, selectTrain, cancelFollow, nationalStations = []) {
  const stations = railway?.south.stations ?? nationalStations;
  const boundsPoints = railway?.south.points ?? [[73, 18], [135, 54]];
  const bounds = boundsPoints.reduce((box, [lng, lat]) => box.extend([lng, lat]), new maplibregl.LngLatBounds());
  const routeFeature = (points, approximate = false) => ({
    type: 'Feature', properties: { approximate }, geometry: { type: 'LineString', coordinates: points },
  });
  function routeSections(points, approximate) {
    if (points.length < 2) return [];
    if (approximate) return [routeFeature(points, true)];
    const sections = [];
    let start = 0;
    for (let i = 1; i < points.length; i++) {
      if (!isTrackGap(points[i - 1], points[i])) continue;
      if (i - start > 1) sections.push(routeFeature(points.slice(start, i)));
      sections.push(routeFeature([points[i - 1], points[i]], true));
      start = i;
    }
    if (points.length - start > 1) sections.push(routeFeature(points.slice(start)));
    return sections;
  }
  let routeData = collection(railway
    ? Object.values(railway).map((track) => routeFeature(track.points.map(([lng, lat]) => [lng, lat])))
    : []);
  let networkData = collection();
  let routeStations = collection();
  const overviewPadding = { top: 70, bottom: 58, left: 55, right: 105 };
  const map = new maplibregl.Map({
    container, style: mapStyle(!railway), attributionControl: { compact: true },
    dragRotate: false, pitchWithRotate: false, touchPitch: false,
    minZoom: 3, maxZoom: 18, renderWorldCopies: false,
    bounds, fitBoundsOptions: { padding: overviewPadding },
  });
  map.touchZoomRotate.disableRotation();
  let following = false;
  let pose = null;
  let trainData = collection();
  const markerElement = document.createElement('div');
  markerElement.className = 'selected-map-train';
  const markerArrow = document.createElement('span');
  markerArrow.className = 'selected-map-arrow';
  const markerLabel = document.createElement('span');
  markerLabel.className = 'selected-map-code';
  markerElement.append(markerArrow, markerLabel);
  const selectedMarker = new maplibregl.Marker({ element: markerElement, anchor: 'center' });
  const card = container.parentElement.querySelector('.selected-card');

  function followOffset() {
    if (!card || card.hidden) return [0, 0];
    const x = container.clientWidth / 2;
    const y = container.clientHeight / 2;
    const right = card.offsetLeft + card.offsetWidth;
    const top = card.offsetTop;
    if (x > right + 24 || y < top - 24) return [0, 0];
    // Leave room for the legend above the train and the timetable beside it.
    if (top >= 140) return [0, Math.round((top + 60) / 2 - y)];
    return [Math.round(right + (container.clientWidth - right) / 3 - x), 0];
  }

  function trainAtPixel(pixel) {
    const radius = railway ? 3 : 9;
    const hits = map.queryRenderedFeatures(
      [[pixel.x - radius, pixel.y - radius], [pixel.x + radius, pixel.y + radius]],
      { layers: ['trains'] },
    );
    let nearest;
    let bestDistance = Infinity;
    for (const hit of hits) {
      const projected = map.project(hit.geometry.coordinates);
      const distance = Math.hypot(pixel.x - projected.x, pixel.y - projected.y);
      if (distance < bestDistance) {
        bestDistance = distance;
        nearest = hit.properties.id;
      }
    }
    return nearest;
  }

  function centerFollowCamera() {
    const [dx, dy] = followOffset();
    const pixel = map.project(pose.position);
    const target = map.unproject([pixel.x - dx, pixel.y - dy]);
    const center = map.getCenter();
    if (Math.abs(center.lng - target.lng) < 1e-8 && Math.abs(center.lat - target.lat) < 1e-8) return;
    map.jumpTo({ center: target });
  }

  map.once('style.load', () => {
    if (!railway) {
      map.addSource('national-network', { type: 'geojson', data: networkData, tolerance: 0.15 });
      map.addLayer({
        id: 'national-network', type: 'line', source: 'national-network',
        filter: ['==', ['get', 'approximate'], false],
        layout: { 'line-cap': 'round', 'line-join': 'round' },
        paint: {
          'line-color': '#91c4df',
          'line-opacity': ['interpolate', ['linear'], ['zoom'], 3, 0.67, 6, 0.88, 9, 0.72],
          'line-width': ['interpolate', ['linear'], ['zoom'], 3, 0.8, 6, 1.35, 9, 2],
        },
      });
      map.addLayer({
        id: 'national-gaps', type: 'line', source: 'national-network',
        filter: ['==', ['get', 'approximate'], true],
        paint: { 'line-color': '#91c4df', 'line-opacity': 0.6, 'line-width': 1.5, 'line-dasharray': [3, 3] },
      });
    }
    map.addSource('route', { type: 'geojson', data: routeData, tolerance: 0.15 });
    map.addSource('stations', {
      type: 'geojson', data: collection(stations.map(({ position }) => point(position, {}))),
    });
    map.addSource('trains', { type: 'geojson', data: trainData });
    map.addLayer({ id: 'route-glow', type: 'line', source: 'route', paint: {
      'line-color': ROUTE_COLOR, 'line-blur': 5, 'line-width': 13,
      'line-opacity': ['interpolate', ['linear'], ['zoom'], 5, 0.48, 15, 0.2],
    }, filter: ['==', ['get', 'approximate'], false] });
    map.addLayer({
      id: 'route-line', type: 'line', source: 'route', layout: { 'line-cap': 'round', 'line-join': 'round' },
      filter: ['==', ['get', 'approximate'], false],
      paint: { 'line-color': ROUTE_COLOR, 'line-width': ['interpolate', ['linear'], ['zoom'], 5, 2.7, 16, 3] },
    });
    map.addLayer({ id: 'approximate-route', type: 'line', source: 'route',
      filter: ['==', ['get', 'approximate'], true],
      paint: { 'line-color': ROUTE_COLOR, 'line-width': 2, 'line-dasharray': [3, 3] },
    });
    map.addLayer({ id: 'stations', type: 'circle', source: 'stations', paint: {
      'circle-color': '#162d3e', 'circle-stroke-color': '#8bedda', 'circle-stroke-width': 1.2,
      'circle-radius': ['interpolate', ['linear'], ['zoom'], 5, 2, 10, 4.5],
    }, minzoom: railway ? 0 : 8 });
    map.addLayer({ id: 'trains', type: 'circle', source: 'trains', paint: {
      'circle-color': ['case', ['==', ['get', 'direction'], 1], '#a2f8e5', '#97c8ff'],
      'circle-radius': railway ? 4.4 : ['interpolate', ['linear'], ['zoom'], 3, 2, 6, 3, 10, 4.4],
      'circle-stroke-width': railway ? 1.5 : 0.7, 'circle-stroke-color': '#253d51',
    } });
    if (!railway) {
      map.addSource('route-stations', { type: 'geojson', data: routeStations });
      map.addLayer({ id: 'route-station-dots', type: 'circle', source: 'route-stations', paint: {
        'circle-color': '#153448',
        'circle-radius': ['case', ['get', 'terminal'], 4.5, 3.3],
        'circle-stroke-color': '#aaffeb',
        'circle-stroke-width': 1.5,
      } });
      map.addLayer({
        id: 'route-station-labels', type: 'symbol', source: 'route-stations',
        layout: {
          'text-field': ['get', 'name'],
          'text-font': ['Noto Sans Regular'],
          'text-size': ['interpolate', ['linear'], ['zoom'], 4, 11, 10, 13, 15, 15],
          'text-variable-anchor': ['top', 'bottom', 'right', 'left'],
          'text-radial-offset': 0.58,
          'text-padding': 1,
          'symbol-sort-key': ['case', ['get', 'terminal'], 0, 1],
        },
        paint: {
          'text-color': '#ecfff9',
          'text-halo-color': '#112837',
          'text-halo-width': 1.6,
        },
      });
    }
    for (const station of stations) {
      if (!railway || !majorStations.has(station.name)) continue;
      const label = document.createElement('span');
      label.className = 'map-station';
      label.textContent = station.name;
      new maplibregl.Marker({ element: label, anchor: 'left', offset: [6, 0] }).setLngLat(station.position).addTo(map);
    }
    map.on('click', (event) => {
      const id = trainAtPixel(event.point);
      if (id) selectTrain(id);
    });
    map.on('mouseenter', 'trains', () => { map.getCanvas().style.cursor = 'pointer'; });
    map.on('mouseleave', 'trains', () => { map.getCanvas().style.cursor = ''; });
  });

  map.on('dragstart', (event) => { if (following && event.originalEvent) cancelFollow(); });
  map.on('moveend', (event) => {
    if (following && pose && event.followTransition) centerFollowCamera();
  });

  function updateTrains(activeTrains) {
    if (activeTrains.length || trainData.features.length) {
      trainData = collection(activeTrains.map(({ position, id, direction }) => point(position, { id, direction })));
      map.getSource('trains')?.setData(trainData);
    }
  }

  function updateSelected(selected) {
    pose = selected?.pose ?? null;
    if (selected?.active) {
      markerLabel.textContent = selected.code;
      markerArrow.style.rotate = `${pose.bearing}deg`;
      selectedMarker.setLngLat(pose.position);
      if (!markerElement.isConnected) selectedMarker.addTo(map);
    } else if (markerElement.isConnected) selectedMarker.remove();
    if (following && pose && !map.isEasing()) centerFollowCamera();
  }

  return {
    setNetwork(data) {
      networkData = data;
      map.getSource('national-network')?.setData(networkData);
    },
    setRoute(points, approximate, stops = []) {
      routeData = collection(routeSections(points, approximate));
      routeStations = collection(stops.map(({ name, position }, index) => (
        point(position, { name, terminal: index === 0 || index === stops.length - 1 })
      )));
      map.getSource('route')?.setData(routeData);
      map.getSource('route-stations')?.setData(routeStations);
    },
    focusRoute(points) {
      if (points.length < 2) return;
      following = false;
      const routeBounds = points.reduce((box, position) => box.extend(position), new maplibregl.LngLatBounds());
      const compact = container.clientWidth < 450;
      map.fitBounds(routeBounds, {
        padding: compact ? { top: 58, bottom: 90, left: 35, right: 35 } : overviewPadding,
        maxZoom: 12,
        duration: 650,
      });
    },
    overview() {
      following = false;
      map.fitBounds(bounds, { padding: overviewPadding, duration: 750 });
    },
    follow(nextPose) {
      following = true;
      pose = nextPose;
      map.easeTo({ center: pose.position, offset: followOffset(), zoom: FOLLOW_ZOOM, duration: 650 }, { followTransition: true });
    },
    release() {
      following = false;
      map.stop();
    },
    update(activeTrains, selected) {
      updateTrains(activeTrains);
      updateSelected(selected);
    },
    updateTrains,
    updateSelected,
    zoom(direction) { map.zoomTo(map.getZoom() + direction, { duration: 220 }); },
  };
}
