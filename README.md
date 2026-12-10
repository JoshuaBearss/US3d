# US 3D Terrain Extractor (web version)

Draw a rectangle, or a shape with any outline, anywhere in the US and download a textured 3D model (OBJ + MTL + textures) of
it, in NAD83(2011) State Plane feet. Everything runs in the visitor's browser: there is no server
code, no Python and nothing to install. The site is just static files.

## Files

```
index.html          the app (map, settings, progress, 3D preview)
js/app.js           user interface and 3D preview
js/pipeline.js      the six extraction phases
js/elevation.js     USGS 3DEP elevation service, Terrarium fallback
js/texture.js       Esri World Imagery stitching
js/buildings.js     OpenStreetMap buildings (Overpass) and extrusion
js/roofs.js         hipped / gabled roofs
js/facades.js       building types and facade textures
js/exporter.js      OBJ / MTL / metadata / README, ZIP
js/stateplane.js    State Plane zones and coordinate conversion
js/mesh.js, geom.js, util.js, libs.js
data/zones.json     123 NAD83(2011) State Plane zones in feet (from the EPSG database)
.nojekyll           tells GitHub Pages to serve the files as they are
```

Libraries (Leaflet, three.js, proj4js, earcut, polygon-clipping, fflate, geotiff.js) load from public CDNs.

### Drawing the area

- **Draw Rectangle**: click and drag.
- **Draw Shape**: click each corner, then close it by clicking the first corner, double-clicking or pressing
  *Finish Shape*. Backspace undoes the last corner; Esc cancels. Edges may not cross. After drawing, drag the white corner handles to adjust.
  The terrain is cut exactly along the outline. Houses on the edge are kept whole if their centre is inside;
  larger buildings are cut at the edge. The outline's corners are saved in `georef_metadata.json` (`aoi.shape`),
  in latitude/longitude and, for State Plane output, in feet.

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
