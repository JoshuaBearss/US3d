"""Build data/lidar_index.json: a compact list of the USGS 3DEP lidar point clouds on AWS
(s3://usgs-lidar-public, Entwine EPT format) with each project's lon/lat bounding box and year.

Refresh it now and then (new projects are added):
    curl -L -o resources.geojson https://raw.githubusercontent.com/hobuinc/usgs-lidar/master/boundaries/resources.geojson
    python tools/make_lidar_index.py resources.geojson data/lidar_index.json
"""
import json, re, sys

def bbox(geom):
    xs, ys = [], []
    def walk(c):
        if isinstance(c[0], (int, float)):
            xs.append(c[0]); ys.append(c[1])
        else:
            for k in c: walk(k)
    walk(geom['coordinates'])
    return [round(min(xs), 5), round(min(ys), 5), round(max(xs), 5), round(max(ys), 5)]

src, dst = sys.argv[1], sys.argv[2]
out = []
for f in json.load(open(src, encoding='utf-8'))['features']:
    p, g = f['properties'], f.get('geometry')
    if not g or not p.get('name'):
        continue
    years = re.findall(r'(?:19|20)\d\d', p['name'])
    out.append([p['name'], *bbox(g), int(years[-1]) if years else 0, int(p.get('count') or 0)])
out.sort(key=lambda r: (-r[5], r[0]))
with open(dst, 'w', encoding='utf-8', newline='\n') as fh:
    fh.write('{"source":"https://raw.githubusercontent.com/hobuinc/usgs-lidar/master/boundaries/resources.geojson",\n'
             '"fields":["name","west","south","east","north","year","points"],\n"projects":[\n')
    fh.write(',\n'.join(json.dumps(r, separators=(',', ':')) for r in out))
    fh.write('\n]}\n')
print(len(out), 'projects')
