#!/usr/bin/env python3
"""
scripts/fetch_places.py
Positions and Tamil names of the road-sign pins, from OpenStreetMap (Overpass).
Which places get a pin is a choice made in config/area.json ("pinPlaces").
Road pins are placed on the named road, at the node nearest the anchor place.

Outputs web/data/places.json. Stops with an error if any pin cannot be found:
no coordinate is ever typed in by hand.
"""
import json
import math
import pathlib
import sys

import requests

ROOT = pathlib.Path(__file__).resolve().parent.parent
OUT = ROOT / "web" / "data" / "places.json"
URL = "https://overpass-api.de/api/interpreter"


def query(cfg):
    pins, box = cfg["pinPlaces"], cfg["pinSearchBox"]
    b = f'({box["south"]},{box["west"]},{box["north"]},{box["east"]})'
    parts = []
    for p in pins:
        parts.append(f'nwr["name"~"{p["match"]}",i]{p["filter"]}{b};')
        if p.get("road"):
            parts.append(f'way["highway"]["name"~"{p["road"]}",i]{b};')
    return f'[out:json][timeout:90];({"".join(parts)});out geom;'


def points(el):
    """All lon/lat points of an OSM element."""
    if el["type"] == "node":
        return [(el["lon"], el["lat"])]
    geoms = el.get("geometry") or [g for m in el.get("members", []) for g in (m.get("geometry") or [])]
    return [(g["lon"], g["lat"]) for g in geoms if g]


def centre(el):
    pts = points(el)
    lons, lats = [p[0] for p in pts], [p[1] for p in pts]
    return (min(lons) + max(lons)) / 2, (min(lats) + max(lats)) / 2


def main():
    cfg = json.loads((ROOT / "config" / "area.json").read_text(encoding="utf-8"))
    resp = requests.post(URL, data={"data": query(cfg)}, timeout=120,
                         headers={"User-Agent": "flood-visualisation-script/1.0"})
    resp.raise_for_status()
    elements = resp.json()["elements"]
    import re

    result, missing = [], []
    for pin in cfg["pinPlaces"]:
        key, value = re.findall(r'"([^"]+)"', pin["filter"])[0], None
        found = re.findall(r'\["([^"]+)"(?:[=~]"([^"]+)")?\]', pin["filter"])
        key, value = found[0]

        def matches(el):
            tags = el.get("tags", {})
            if not re.search(pin["match"], tags.get("name", ""), re.I) or key not in tags:
                return False
            return not value or re.search(value, tags[key])

        anchor = next((el for el in elements if matches(el) and points(el)), None)
        if not anchor:
            missing.append(pin["label"] + " " + pin.get("sub", ""))
            continue
        lon, lat = centre(anchor)
        tags = anchor.get("tags", {})
        osm_id = f'{anchor["type"]}/{anchor["id"]}'
        about = tags.get("name:en") or tags.get("name")
        if pin.get("road"):
            nodes = [(pt, el) for el in elements
                     if el.get("tags", {}).get("highway") and re.search(pin["road"], el["tags"].get("name", ""), re.I)
                     for pt in points(el)]
            if not nodes:
                missing.append(pin["label"] + " road")
                continue
            k = math.cos(math.radians(lat))
            (lon, lat), way = min(nodes, key=lambda n: math.hypot((n[0][0] - lon) * k, n[0][1] - lat))
            about = way["tags"]["name"]
        result.append({
            "label": pin["label"], "sub": pin.get("sub"), "kind": "road" if pin.get("road") else "area",
            "ta": tags.get("name:ta"), "about": about, "osm": osm_id,
            "lon": round(lon, 5), "lat": round(lat, 5),
        })

    if missing:
        sys.exit("Not found in OpenStreetMap (nothing written): " + ", ".join(missing))
    OUT.write_text(json.dumps(result, ensure_ascii=False, indent=1), encoding="utf-8")
    print(f"Saved {len(result)} pins -> {OUT}")


if __name__ == "__main__":
    main()
