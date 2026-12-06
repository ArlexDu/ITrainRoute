import maplibregl from 'maplibre-gl';
import 'maplibre-gl/dist/maplibre-gl.css';

const FOLLOW_ZOOM = 12;
const ROUTE_COLOR = '#47e3c4';
const point = (coordinates, properties) => ({
  type: 'Feature', geometry: { type: 'Point', coordinates }, properties,
});
const collection = (features = []) => ({ type: 'FeatureCollection', features });
const baseLayer = (id, type, sourceLayer, paint, extra = {}) => ({
  id, type, source: 'basemap', 'source-layer': sourceLayer, paint, ...extra,
});

function mapStyle() {
  return {
    version: 8,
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
    ],
  };
}

const majorStations = new Set(['北京南', '天津南', '济南西', '徐州东', '蚌埠南', '南京南', '苏州北', '上海虹桥']);

export function createRailMap(container, railway, selectTrain, cancelFollow) {
  const route = railway.south;
  const bounds = route.points.reduce((box, [lng, lat]) => box.extend([lng, lat]), new maplibregl.LngLatBounds());
  const overviewPadding = { top: 70, bottom: 58, left: 55, right: 105 };
  const map = new maplibregl.Map({
    container, style: mapStyle(), attributionControl: { compact: true },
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

  function centerFollowCamera() {
    const center = map.getCenter();
    if (Math.abs(center.lng - pose.position[0]) < 1e-8
        && Math.abs(center.lat - pose.position[1]) < 1e-8) return;
    map.jumpTo({ center: pose.position });
  }

  map.once('style.load', () => {
    map.addSource('route', {
      type: 'geojson',
      data: collection(Object.values(railway).map((track) => ({
        type: 'Feature', properties: {},
        geometry: { type: 'LineString', coordinates: track.points.map(([lng, lat]) => [lng, lat]) },
      }))),
    });
    map.addSource('stations', {
      type: 'geojson', data: collection(route.stations.map(({ position }) => point(position, {}))),
    });
    map.addSource('trains', { type: 'geojson', data: trainData });
    map.addLayer({ id: 'route-glow', type: 'line', source: 'route', paint: {
      'line-color': ROUTE_COLOR, 'line-blur': 5, 'line-width': 13,
      'line-opacity': ['interpolate', ['linear'], ['zoom'], 5, 0.48, 15, 0.2],
    } });
    map.addLayer({
      id: 'route-line', type: 'line', source: 'route', layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: { 'line-color': ROUTE_COLOR, 'line-width': ['interpolate', ['linear'], ['zoom'], 5, 2.7, 16, 3] },
    });
    map.addLayer({ id: 'stations', type: 'circle', source: 'stations', paint: {
      'circle-color': '#162d3e', 'circle-stroke-color': '#8bedda', 'circle-stroke-width': 1.2,
      'circle-radius': ['interpolate', ['linear'], ['zoom'], 5, 2, 10, 4.5],
    } });
    map.addLayer({ id: 'trains', type: 'circle', source: 'trains', paint: {
      'circle-color': ['case', ['==', ['get', 'direction'], 1], '#a2f8e5', '#97c8ff'],
      'circle-radius': 4.4, 'circle-stroke-width': 1.5, 'circle-stroke-color': '#253d51',
    } });
    for (const station of route.stations) {
      if (!majorStations.has(station.name)) continue;
      const label = document.createElement('span');
      label.className = 'map-station';
      label.textContent = station.name;
      new maplibregl.Marker({ element: label, anchor: 'left', offset: [6, 0] }).setLngLat(station.position).addTo(map);
    }
    map.on('click', 'trains', (event) => {
      const id = event.features?.[0]?.properties.id;
      if (id) selectTrain(id);
    });
    map.on('mouseenter', 'trains', () => { map.getCanvas().style.cursor = 'pointer'; });
    map.on('mouseleave', 'trains', () => { map.getCanvas().style.cursor = ''; });
  });

  map.on('dragstart', (event) => { if (following && event.originalEvent) cancelFollow(); });
  map.on('moveend', (event) => {
    if (following && pose && event.followTransition) centerFollowCamera();
  });

  return {
    overview() {
      following = false;
      map.fitBounds(bounds, { padding: overviewPadding, duration: 750 });
    },
    follow(nextPose) {
      following = true;
      pose = nextPose;
      map.easeTo({ center: pose.position, zoom: FOLLOW_ZOOM, duration: 650 }, { followTransition: true });
    },
    release() {
      following = false;
      map.stop();
    },
    update(activeTrains, selected) {
      pose = selected?.pose ?? null;
      trainData = collection(activeTrains.map(({ position, id, direction }) => point(position, { id, direction })));
      map.getSource('trains')?.setData(trainData);
      if (selected?.active) {
        markerLabel.textContent = selected.code;
        markerArrow.style.rotate = `${pose.bearing}deg`;
        selectedMarker.setLngLat(pose.position);
        if (!markerElement.isConnected) selectedMarker.addTo(map);
      } else if (markerElement.isConnected) selectedMarker.remove();
      if (following && pose && !map.isEasing()) centerFollowCamera();
    },
    zoom(direction) { map.zoomTo(map.getZoom() + direction, { duration: 220 }); },
  };
}
