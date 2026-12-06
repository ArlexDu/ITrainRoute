"""Build the 3D Jinghu track snapshot from OSM and Mapterhorn (Python 3.10+, Pillow)."""

import argparse
from collections import Counter, defaultdict
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from heapq import heappop, heappush
from io import BytesIO
import json
import math
from pathlib import Path
from statistics import median
from urllib.request import Request, urlopen

from PIL import Image

ROOT = Path(__file__).resolve().parents[1]
OSM_URL = "https://api.openstreetmap.org/api/0.6/relation/356778/full.json"
DEM_URL = "https://tiles.mapterhorn.com/{z}/{x}/{y}.webp"
DEM_ZOOM = 11
TILE_SIZE = 512
STEP_METERS = 75
MAX_GRADE = 0.02
DASHENGGUAN_CLEARANCE_METERS = 32
DASHENGGUAN_SOURCE = "https://www.crhic.cn/ztgycn/cpyyw/gjgcp/2025112915301225236/index.html"
DASHENGGUAN_DESIGN = {
    "source": "https://doi.org/10.2749/101686610792016907",
    "verticalCurveRadiusMeters": 35000,
    "northApproachGradientPermille": 5.9,
    "northApproachSource": "https://cndao.com/productdetails.aspx?productID=82789",
}
XIKEMA_NO2 = {
    "name": "西渴马二号隧道",
    "source": "https://m.fx361.com/news/2011/0911/21443644.html",
    "designChainage": ["DK423+395", "DK424+373"],
    "designLengthMeters": 978,
    "southboundGradientPermille": -3,
}
XIKEMA_NO2_WAY = {"south": 730689571, "north": 310687404}


def download(url):
    request = Request(url, headers={"User-Agent": "ITrainRoute/0.2 (Jinghu profile generator)"})
    with urlopen(request, timeout=22) as response:
        return response.read()


def meters(a, b):
    east = (b[0] - a[0]) * math.cos(math.radians((a[1] + b[1]) / 2))
    return 111195 * math.hypot(east, b[1] - a[1])


def mix(a, b, fraction):
    return tuple(start + (end - start) * fraction for start, end in zip(a, b))


def components(graph):
    unvisited = set(graph)
    while unvisited:
        queue = [unvisited.pop()]
        for node in queue:
            for neighbor, _, _ in graph[node]:
                if neighbor in unvisited:
                    unvisited.remove(neighbor)
                    queue.append(neighbor)
        yield set(queue)


def shortest_path(graph, start, end):
    queue = [(0, start)]
    costs = {start: 0}
    parents = {}
    while queue:
        cost, node = heappop(queue)
        if node == end:
            break
        if cost > costs[node]:
            continue
        for neighbor, length, way_id in graph[node]:
            next_cost = cost + length
            if next_cost < costs.get(neighbor, math.inf):
                costs[neighbor] = next_cost
                parents[neighbor] = (node, way_id)
                heappush(queue, (next_cost, neighbor))
    path = []
    while end != start:
        previous, way_id = parents[end]
        path.append((previous, end, way_id))
        end = previous
    return list(reversed(path))


def read_tracks(raw):
    objects = raw["elements"]
    relation = next(item for item in objects if item["type"] == "relation" and item["id"] == 356778)
    nodes = {item["id"]: (item["lon"], item["lat"]) for item in objects if item["type"] == "node"}
    members = {member["ref"] for member in relation["members"] if member["type"] == "node"}
    ways = {item["id"]: item for item in objects if item["type"] == "way"}
    stations = {
        item["tags"]["name"]: nodes[item["id"]]
        for item in objects
        if item["id"] in members and item["type"] == "node" and item.get("tags", {}).get("railway") == "station"
    }
    graph = defaultdict(list)
    for way in ways.values():
        for a, b in zip(way["nodes"], way["nodes"][1:]):
            length = meters(nodes[a], nodes[b])
            if length:
                graph[a].append((b, length, way["id"]))
                graph[b].append((a, length, way["id"]))

    tracks = {}
    for component in components(graph):
        start = min(component, key=lambda node: meters(stations["北京南"], nodes[node]))
        end = min(component, key=lambda node: meters(stations["上海虹桥"], nodes[node]))
        if max(meters(stations["北京南"], nodes[start]), meters(stations["上海虹桥"], nodes[end])) > 150:
            continue
        votes = Counter(
            "south" if nodes[way["nodes"][0]][1] > nodes[way["nodes"][-1]][1] else "north"
            for way in ways.values()
            if way["nodes"][0] in component and way["tags"].get("oneway") == "yes"
        )
        if not votes:
            raise ValueError("OSM track has no directional evidence")
        direction, count = votes.most_common(1)[0]
        other_count = sum(votes.values()) - count
        if count < other_count * 3 or direction in tracks:
            raise ValueError(f"Ambiguous track direction: {votes}")
        path = shortest_path(graph, start, end)
        tracks[direction] = subdivide(path, nodes, ways)
    if tracks.keys() != {"south", "north"} or len(stations) != 23:
        raise ValueError("Expected two end-to-end tracks and 23 OSM stations")
    return tracks, stations, relation


def subdivide(path, nodes, ways):
    points = [nodes[path[0][0]]]
    distance = [0]
    sections = []
    for a, b, way_id in path:
        if not sections or sections[-1][4] != way_id:
            tags = ways[way_id]["tags"]
            kind = "tunnel" if tags.get("tunnel") in ("yes", "building_passage") else (
                "bridge" if tags.get("bridge") in ("yes", "viaduct") else "surface"
            )
            name = tags.get(f"{kind}:name") or tags.get(f"{kind}:name:en")
            sections.append([len(points) - 1, None, kind, name, way_id])
        length = meters(nodes[a], nodes[b])
        divisions = math.ceil(length / STEP_METERS)
        for index in range(1, divisions + 1):
            points.append(mix(nodes[a], nodes[b], index / divisions))
            distance.append(distance[-1] + length / divisions)
        sections[-1][1] = len(points) - 1
    if not 1_280_000 < distance[-1] < 1_350_000:
        raise ValueError(f"Unexpected track length: {distance[-1]:.0f} m")
    return points, distance, sections


def world_pixel(position):
    longitude, latitude = position
    width = TILE_SIZE * 2 ** DEM_ZOOM
    return (
        width * (longitude + 180) / 360 - 0.5,
        width * (1 - math.asinh(math.tan(math.radians(latitude))) / math.pi) / 2 - 0.5,
    )


class Terrain:
    def __init__(self, positions, folder):
        folder.mkdir(parents=True, exist_ok=True)
        coordinates = set()
        for position in positions:
            x, y = map(math.floor, world_pixel(position))
            coordinates.update(((x + dx) // TILE_SIZE, (y + dy) // TILE_SIZE)
                               for dx in range(2) for dy in range(2))

        def load(key):
            x, y = key
            file = folder / f"{DEM_ZOOM}-{x}-{y}.webp"
            if not file.exists():
                payload = download(DEM_URL.format(z=DEM_ZOOM, x=x, y=y))
                with Image.open(BytesIO(payload)) as image:
                    image.verify()
                file.write_bytes(payload)
            with Image.open(file) as image:
                if image.size != (TILE_SIZE, TILE_SIZE):
                    raise ValueError(f"Unexpected DEM tile dimensions: {key}")
                return key, image.convert("RGB")

        print(f"Reading {len(coordinates)} DEM tiles", flush=True)
        with ThreadPoolExecutor(max_workers=5) as pool:
            self.tiles = dict(pool.map(load, sorted(coordinates)))

    def pixel_height(self, x, y):
        r, g, b = self.tiles[x // TILE_SIZE, y // TILE_SIZE].getpixel((x % TILE_SIZE, y % TILE_SIZE))
        return r * 256 + g + b / 256 - 32768

    def height(self, position):
        x, y = world_pixel(position)
        left, top = math.floor(x), math.floor(y)
        dx, dy = x - left, y - top
        return sum(
            self.pixel_height(left + ix, top + iy) * wx * wy
            for ix, wx in enumerate((1 - dx, dx)) for iy, wy in enumerate((1 - dy, dy))
        )


def structure_runs(sections):
    runs = []
    for begin, end, kind, _, _ in sections:
        if runs and runs[-1][2] == kind:
            runs[-1][1] = end
        else:
            runs.append([begin, end, kind])
    return runs


def estimate_profile(distance, ground, sections):
    runs = structure_runs(sections)
    surface = list(ground)
    # Give underground interiors a portal-to-portal grade before smoothing, so a hill
    # over a tunnel does not pull the estimated rail up at either entrance.
    for begin, end, kind in runs:
        if kind == "tunnel":
            portal = (ground[begin], ground[end])
            for index in range(begin + 1, end):
                fraction = (distance[index] - distance[begin]) / (distance[end] - distance[begin])
                surface[index] = portal[0] + (portal[1] - portal[0]) * fraction

    rail = []
    for index, along in enumerate(distance):
        left = index
        right = index + 1
        while left > 0 and along - distance[left - 1] <= 185:
            left -= 1
        while right < len(distance) and distance[right] - along <= 185:
            right += 1
        rail.append(median(surface[left:right]) + 1.0)

    for begin, end, kind in runs:
        if kind == "tunnel":
            continue
        length = distance[end] - distance[begin]
        lift = min(9.0, 2.0 + length / 250)
        for index in range(begin, end + 1):
            if kind == "bridge":
                from_end = min(distance[index] - distance[begin], distance[end] - distance[index])
                blend = min(1, from_end / min(400, length / 2))
                rail[index] += lift * blend * blend * (3 - 2 * blend)
            rail[index] = max(rail[index], ground[index] + 0.45)

    for begin, end, kind, name, _ in sections:
        if kind != "bridge" or name != "大胜关长江大桥":
            continue
        # The mapped arch crosses the main channel around its southeastern third.
        # Use published navigation clearance relative to the DEM water surface as a
        # lower bound on the *simulation* deck. Design water level and rail elevation
        # are separate measurements, neither of which is supplied by this source.
        length = distance[end] - distance[begin]
        for index in range(begin, end + 1):
            fraction = (distance[index] - distance[begin]) / length
            if 0.60 <= fraction <= 0.80:
                rail[index] = max(rail[index], ground[index] + DASHENGGUAN_CLEARANCE_METERS)

    # Limit the proxy grade in both directions before interpolating the portals.
    # These values represent a continuous simulation profile, not surveyed track levels.
    for indexes, step in ((range(1, len(rail)), -1), (range(len(rail) - 2, -1, -1), 1)):
        for index in indexes:
            neighbor = index + step
            limit = MAX_GRADE * abs(distance[index] - distance[neighbor])
            rail[index] = max(rail[index], rail[neighbor] - limit)

    for begin, end, kind in runs:
        if kind == "tunnel":
            length = distance[end] - distance[begin]
            for index in range(begin + 1, end):
                fraction = (distance[index] - distance[begin]) / length
                rail[index] = rail[begin] + (rail[end] - rail[begin]) * fraction
    return rail


def apply_xikema_no2_grade(direction, distance, rail, sections):
    way_id = XIKEMA_NO2_WAY[direction]
    previous = next(section for section in sections if section[3] == "Xikema Nr. 1 Tunnel")
    current = next(section for section in sections if section[4] == way_id)
    start, end, kind, _, _ = current
    length = distance[end] - distance[start]
    separation = distance[start] - distance[previous[1]]
    if kind != "tunnel" or not 0 < separation < 250 or abs(length - XIKEMA_NO2["designLengthMeters"]) > 30:
        raise ValueError(f"Could not match the published Xikema No. 2 grade to OSM way {way_id}")

    # Fit only the slope. Center elevation remains the mean of the estimated portals.
    old_portals = rail[start], rail[end]
    midpoint_height = sum(old_portals) / 2
    midpoint_distance = (distance[start] + distance[end]) / 2
    grade = XIKEMA_NO2["southboundGradientPermille"] / 1000
    for index in range(start, end + 1):
        rail[index] = midpoint_height + (distance[index] - midpoint_distance) * grade

    # Fade the portal corrections into the existing estimate without a height step.
    for portal, old_height, step in ((start, old_portals[0], -1), (end, old_portals[1], 1)):
        delta = rail[portal] - old_height
        blend_length = min(150, separation) if step == -1 else 150
        index = portal + step
        while 0 < index < len(rail) - 1:
            from_portal = abs(distance[index] - distance[portal])
            progress = min(1, from_portal / blend_length)
            candidate = rail[index] + delta * (1 - progress**2 * (3 - 2 * progress))
            neighbor = index - step
            limit = MAX_GRADE * abs(distance[index] - distance[neighbor])
            height = max(rail[neighbor] - limit, min(rail[neighbor] + limit, candidate))
            if progress == 1 and height == rail[index]:
                break
            rail[index] = height
            index += step

    current[3] = XIKEMA_NO2["name"]
    return {str(way_id): XIKEMA_NO2}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--osm", type=Path, help="Use an existing OSM full relation response")
    parser.add_argument("--cache", type=Path, required=True, help="Directory for terrain tiles")
    parser.add_argument("--output", type=Path, default=ROOT / "WebContent" / "route-app" / "jinghu-track-profile.json")
    args = parser.parse_args()
    raw = json.loads(args.osm.read_bytes() if args.osm else download(OSM_URL))
    tracks, stations, relation = read_tracks(raw)
    terrain = Terrain((point for points, _, _ in tracks.values() for point in points), args.cache)
    result = {
        "source": {
            "osmRelation": 356778, "osmVersion": relation["version"],
            "terrain": "Mapterhorn", "sampleZoom": DEM_ZOOM,
            "dashengguanDesignClearance": {
                "meters": DASHENGGUAN_CLEARANCE_METERS, "source": DASHENGGUAN_SOURCE,
            },
            "dashengguanRailwayDesign": DASHENGGUAN_DESIGN,
        },
        "generatedAt": datetime.now(timezone.utc).isoformat(),
        "elevationQuality": "estimated",
        "stations": stations,
        "tracks": {},
    }
    for direction, (points, distance, sections) in tracks.items():
        ground = [terrain.height(point) for point in points]
        if min(ground) < -80 or max(ground) > 1500:
            raise ValueError(f"Unexpected terrain values: {min(ground):.1f} to {max(ground):.1f} m")
        rail = estimate_profile(distance, ground, sections)
        grade_references = apply_xikema_no2_grade(direction, distance, rail, sections)
        result["tracks"][direction] = {
            "points": [[round(lon, 7), round(lat, 7), round(z, 2), round(ground_z, 2)]
                       for (lon, lat), z, ground_z in zip(points, rail, ground)],
            "sections": sections,
            "gradeReferences": grade_references,
        }
        print(f"{direction}: {distance[-1] / 1000:.2f} km, {len(points)} points, "
              f"{dict(Counter(kind for _, _, kind in structure_runs(sections)))}", flush=True)
    temporary = args.output.with_suffix(".tmp")
    temporary.write_text(json.dumps(result, ensure_ascii=False, separators=(",", ":")) + "\n", encoding="utf-8")
    temporary.replace(args.output)


if __name__ == "__main__":
    main()
