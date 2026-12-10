# US 3D Terrain Extractor (web version)

Draw a rectangle, or a shape with any outline, anywhere in the US and download a textured 3D model (OBJ + MTL + textures) of
it, in NAD83(2011) State Plane feet. Everything runs in the visitor's browser: there is no server
code, no Python and nothing to install. The site is just static files.

## Files

```
index.html          the app (map, settings, progress, 3D preview)
js/app.js           user interface and 3D preview
js/pipeline.js      the seven extraction phases
js/elevation.js     USGS 3DEP elevation service, Terrarium fallback
js/texture.js       Esri World Imagery stitching
js/buildings.js     OpenStreetMap buildings (Overpass) and extrusion
js/roofs.js         hipped / gabled roofs
js/facades.js       building types and facade textures (incl. OSM material / colour tags)
js/vegetation.js    NAIP NDVI, lidar canopy height, tree detection
js/lidar.js         USGS 3DEP lidar point clouds (EPT / LAZ) read in the browser
js/trees.js         low-poly 3D trees and their textures
js/exporter.js      OBJ / MTL / metadata / README, ZIP
js/stateplane.js    State Plane zones and coordinate conversion
js/mesh.js, geom.js, util.js, libs.js
data/zones.json     123 NAD83(2011) State Plane zones in feet (from the EPSG database)
data/lidar_index.json  USGS lidar projects with their extents (refresh: tools/make_lidar_index.py)
.nojekyll           tells GitHub Pages to serve the files as they are
```

Libraries (Leaflet, three.js, proj4js, earcut, polygon-clipping, fflate, geotiff.js, laz-perf) load from public CDNs.

### Drawing the area

- **Draw Rectangle**: click and drag.
- **Draw Shape**: click each corner, then close it by clicking the first corner, double-clicking or pressing
  *Finish Shape*. Backspace undoes the last corner; Esc cancels. Edges may not cross. After drawing, drag the white corner handles to adjust.
  The terrain is cut exactly along the outline. Houses on the edge are kept whole if their centre is inside;
  larger buildings are cut at the edge. The outline's corners are saved in `georef_metadata.json` (`aoi.shape`),
  in latitude/longitude and, for State Plane output, in feet.

### Trees and vegetation

The *Trees & vegetation* setting adds a tree layer, all computed in the browser from free public data:

1. **NAIP imagery** (USDA, 4 bands incl. near-infrared, via the USGS National Map image service) gives
   NDVI, which separates vegetation from roofs, paving and water.
2. **USGS 3DEP lidar** (the public point clouds on AWS, read tile by tile) gives a canopy height model:
   top surface minus ground. Tree tops are the local high points inside the vegetation mask; each tree's
   crown is grown around its top. Lawns and shrubs under 3 m (10 ft) are not trees.
3. Where no lidar exists, or with *NAIP imagery only*, trees come from the imagery alone (rough-textured
   vegetation split into crowns) and heights are estimated from crown width.

Each tree becomes a low-poly model sized to its height and crown, in the `vegetation_trees` object.
The *Tree shapes* setting picks the growth forms: rounded broadleaf (maple, elm), spreading oak,
pine (tall bare trunk, open top), spruce/fir (layered cone), columnar (cypress, poplar), palm, or
low desert tree. *Auto* uses a mix typical of the area (for example live oak, pine and palm in
Florida) and lidar crown width vs height decides which form fits each tree; *Simple shapes* keeps
the plain ball-and-cone trees. Lidar and NAIP cannot identify species, so forms are a best guess. The ZIP also gets `vegetation/trees.csv` (position, ground elevation, height,
crown diameter, type, shape) and `vegetation/ndvi.png` with a world file. Detection is automatic, so expect
some misses and merged crowns in dense canopy.

### Building walls

Walls use the building's OpenStreetMap `building:material` (brick, wood, vinyl, stucco, plaster, stone,
concrete, block, metal, glass, ...) and `building:colour` tags where mappers added them; other buildings
use the style of their building type.

## Hosting

Upload the **contents of this folder** (index.html at the top level) to any static web host.
It must be served over http(s): opening index.html straight from disk does not work, because
browsers block module scripts and data files on `file://` pages.

### Option A: GitHub Pages (free, permanent URL)

1. Sign in at github.com (or create a free account).
2. Click **+ → New repository**, name it e.g. `us3d-extractor`, set it to **Public**, click **Create repository**.
3. On the new repository page click **uploading an existing file**, drag in everything inside
   this folder (index.html, .nojekyll, README.md and the `js` and `data` folders), then click
   **Commit changes**. Tip: `.nojekyll` is a hidden file; if your file browser hides it,
   skip it, it is optional.
4. Go to **Settings → Pages**. Under *Build and deployment* choose **Deploy from a branch**,
   branch **main**, folder **/ (root)**, then **Save**.
5. After a minute or two the page shows your address:
   `https://<your-user-name>.github.io/us3d-extractor/`.

To update the site later, upload the changed files to the repository again; Pages redeploys
automatically.

### Option B: Netlify (drag and drop)

1. Sign in at app.netlify.com (free account).
2. Open **Sites → Add new site → Deploy manually**.
3. Drag this whole folder onto the drop area. Netlify gives you an address like
   `https://random-name.netlify.app`, which you can rename under *Site configuration → Change site name*.

### Option C: Cloudflare Pages

1. Sign in at dash.cloudflare.com (free account).
2. **Workers & Pages → Create → Pages → Upload assets**, name the project, and upload this folder.
3. Your site is at `https://<project-name>.pages.dev`.

### Test it on your own computer first (optional)

Any static file server works, for example with Python installed:

```
python -m http.server 8080 --directory us3d-web
```

then open http://localhost:8080.

## Notes for a public site

* Data sources are called directly from each visitor's browser: USGS 3DEP and TNM (public
  domain), Esri World Imagery tiles, AWS Terrarium tiles and public Overpass servers. Overpass
  servers are often busy; the app retries across mirrors and continues without buildings if
  all fail.
* Esri basemaps and imagery are subject to Esri's terms of use and require the attribution the
  app shows. For heavy or commercial use, check those terms (an ArcGIS account or a different
  imagery source may be needed).
* Large areas (up to 6.2 mi per side) need a lot of memory in the browser; desktop browsers are
  recommended.
* WGS84 and NAD83(2011) are treated as the same (they differ by about 3–7 ft in the lower 48).
