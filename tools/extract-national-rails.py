"""Extract mainline rail geometry from an OpenStreetMap PBF (requires osmium)."""

import argparse
import json
from pathlib import Path

import osmium


class Railways(osmium.SimpleHandler):
    def __init__(self, output):
        super().__init__()
        self.output = output

    def way(self, way):
        if way.tags.get("railway") != "rail" or way.tags.get("service"):
            return
        if len(way.nodes) < 2 or not all(node.location.valid() for node in way.nodes):
            return
        points = [[round(node.lon, 6), round(node.lat, 6)] for node in way.nodes]
        self.output.write(json.dumps(points, separators=(",", ":")) + "\n")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path)
    parser.add_argument("destination", type=Path)
    args = parser.parse_args()
    with args.destination.open("w", encoding="utf-8") as stream:
        Railways(stream).apply_file(str(args.source), locations=True)
