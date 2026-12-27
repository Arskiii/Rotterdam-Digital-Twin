"""Compile OVapi's gtfs-nl.zip to local map paths and a rail stop lookup.
Run from the project root. shapes.txt © OpenStreetMap contributors, ODbL.
"""
import csv
import io
import json
import math
import sys
import zipfile
from pathlib import Path

origin = json.loads(Path("city.config.json").read_text())["origin"]
def xy(lat, lon):
    return [round((float(lon)-origin["lon"])*111320*math.cos(math.radians(origin["lat"]))),
            round((float(lat)-origin["lat"])*110574)]

def simplify(points, tolerance):
    keep = {0, len(points)-1}
    stack = [(0,len(points)-1)]
    while stack:
        i,j = stack.pop()
        x,y = points[i]
        u,v = points[j][0]-x,points[j][1]-y
        best = tolerance**2
        k = None
        for n in range(i+1,j):
            a,b = points[n][0]-x, points[n][1]-y
            t = max(0,min(1,(a*u+b*v)/(u*u+v*v or 1)))
            d = (a-t*u)**2+(b-t*v)**2
            if d > best:
                best,k = d,n
        if k is not None:
            keep.add(k)
            stack.extend(((i,k),(k,j)))
    return [points[i] for i in sorted(keep)]

def rows(name):
    with archive.open(name+".txt") as raw:
        yield from csv.DictReader(io.TextIOWrapper(raw,encoding="utf-8-sig"))

# GTFS has no height. Join only to OSM tunnels of the same railway type.
# Bin short samples for a bounded spatial lookup even on the national file.
tunnel_cells = {}
railways = Path(sys.argv[2] if len(sys.argv) > 2 else "data/raw/rail.json")
if railways.is_file():
    for way in json.loads(railways.read_text())["elements"]:
        tags = way.get("tags", {})
        railkind = {"rail":3,"tram":0,"subway":1,"light_rail":1}.get(tags.get("railway"))
        if railkind is None or tags.get("tunnel", "no") == "no":
            continue
        coords = [xy(p["lat"],p["lon"]) for p in way.get("geometry", [])]
        for (x,y),(u,v) in zip(coords,coords[1:]):
            n = max(1,math.ceil(math.hypot(u-x,v-y)/6))
            for i in range(n+1):
                a,b = x+(u-x)*i/n,y+(v-y)*i/n
                tunnel_cells.setdefault((railkind,int(a//20),int(b//20)),[]).append((a,b))

def covered(kind,x,y):
    i,j = int(x//20),int(y//20)
    return any((a-x)**2+(b-y)**2<12**2
        for ix in range(i-1,i+2) for iy in range(j-1,j+2)
        for a,b in tunnel_cells.get((kind,ix,iy),[]))

def rail_profile(kind,points):
    out, indices = [points[0]], []
    for (x,y),(u,v) in zip(points,points[1:]):
        n = max(1,math.ceil(math.hypot(u-x,v-y)/45))
        mask = [covered(kind,x+(u-x)*(i+.5)/n,y+(v-y)*(i+.5)/n) for i in range(n)]
        for i,below in enumerate(mask):
            if below:
                indices.append(len(out)-1)
            if below or i == n-1 or mask[i+1]:
                out.append([round(x+(u-x)*(i+1)/n),round(y+(v-y)*(i+1)/n)])
    return out, tuple(indices)

def compile_path():
    if not any(abs(x)<12000 and abs(y)<11000 for x,y in points):
        return
    for kind,ref,agency in shapes.get(key,()):
        # Keep adjacent NS calls beyond the boundary for intercity interpolation.
        limit = 55000 if kind == 3 else 15700
        indices = [i for i,(x,y) in enumerate(points) if abs(x)<limit and abs(y)<limit]
        p = points[indices[0]:indices[-1]+1]
        if len(p)<2:
            continue
        path = simplify(p,5 if kind==3 else 2)
        tunnels = ()
        if kind in (0,1,3) and tunnel_cells:
            path,tunnels = rail_profile(kind,path)
        coords = tuple(c for pt in path for c in pt)
        patterns.add((kind,ref,agency,coords,tunnels) if tunnels else (kind,ref,agency,coords))

with zipfile.ZipFile(sys.argv[1]) as archive:
    stations = {}
    for r in rows("stops"):
        code = r["zone_id"]
        if not code.startswith("IFF:"):
            continue
        x,y = xy(r["stop_lat"],r["stop_lon"])
        if abs(x)<57000 and abs(y)<57000:
            stations[r["stop_id"]] = [x,y]
            stations.setdefault(code[4:], [x,y])
    routes = {}
    for r in rows("routes"):
        kind = {"0":0,"1":1,"3":2,"2":3,"4":4}.get(r["route_type"])
        if kind is None or (kind==3 and r["agency_id"]!="NS"):
            continue
        routes[r["route_id"]] = (kind,"NS" if kind==3 else r["route_short_name"],r["agency_id"])
    shapes = {}
    for r in rows("trips"):
        if r["route_id"] in routes:
            shapes.setdefault(r["shape_id"],set()).add(routes[r["route_id"]])
    patterns = set()
    points = []
    key = None
    with archive.open("shapes.txt") as f:
        reader = csv.reader(io.TextIOWrapper(f, encoding="utf-8-sig"))
        fields = next(reader)
        sid,lat,lon = [fields.index(f) for f in ("shape_id","shape_pt_lat","shape_pt_lon")]
        for row in reader:
            if key != row[sid]:
                compile_path()
                points = []
                key = row[sid]
            if key in shapes:
                points.append(xy(row[lat],row[lon]))
        compile_path()
    if not stations or {p[0] for p in patterns}!={0,1,2,3,4}:
        raise ValueError("Incomplete GTFS, retaining previous map")
    for file,content in [("data/rail-stops.json",stations),("public/data/service-paths.json",sorted(patterns))]:
        Path(file).write_text(json.dumps(content,separators=(",",":"))+"\n")
    print(len(stations),"rail references,",len(patterns),"shapes")
