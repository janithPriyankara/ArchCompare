# ArchCompare

Compare architecture design options **side by side, live**: the existing building on the left, a new design on the right, and a slider to sweep between them. Made for presenting design options to clients. Runs **fully offline** on Windows 10 / 11.

## Download and install

1. Go to **[Releases](https://github.com/janithPriyankara/ArchCompare/releases/latest)** and download **`ArchCompare-Setup-x.y.z.exe`**.
2. Double-click it and click **Next → Install → Finish**. No administrator rights and no internet are needed.
3. Start **ArchCompare** from the desktop icon or the Start menu, then click **Open the sample project**.

> Windows may show *"Windows protected your PC"* the first time, because the installer is new and not yet code-signed.
> Click **More info → Run anyway**. On company PCs that block unknown programs, ask IT to allow ArchCompare.

A portable ZIP (no installation) is also attached to each release.

## What it does

- **Split view**: drag the divider to compare two models that share one camera. Left-only, right-only and swap are also available.
- **Any modelling tool**: FBX, OBJ, IFC, glTF/GLB, DAE, 3DS, STL (export from SketchUp, Revit, Rhino, ArchiCAD…). Units are detected from FBX and IFC files.
- **Large models**: each model is converted once into an optimized, compressed copy (often 3 to 10× smaller). In testing, a 1 GB model with 18 million triangles converted in 18 seconds.
- **Live updates**: when an architect re-exports a model, the new version appears automatically.
- **Client presentations**: full-screen mode, saved camera views (arrow keys or a presentation clicker), a reveal animation, a logo and title, sun position by time of day and date, and 4K screenshots.
- **Adapts to the PC**: detects the graphics card and picks a quality level, and lowers resolution while the camera moves so it stays smooth.

Projects are saved in `Documents\ArchCompare Projects`. Original model files are never modified.

## How it is built

| Part | Technology |
|---|---|
| 3D viewer | three.js (WebGL) running in a Microsoft Edge app window |
| Local engine | Node.js 24 LTS (built-in modules only), bound to 127.0.0.1 |
| FBX conversion | FBX2glTF (Autodesk FBX SDK), Assimp as fallback |
| IFC conversion | web-ifc |
| Optimization | gltfpack / meshoptimizer (meshopt compression) |
| Launcher | small native C program (`launcher/launcher.c`) |
| Installer | NSIS 3 (`installer/ArchCompare.nsi`), per-user, with uninstaller |

```
app/server.js            local engine: projects, conversion queue, file watching, Windows file dialog, Edge launcher
app/lib/convert-worker.js  model conversion in an isolated process
app/lib/ifc2glb.js       IFC → GLB         app/lib/units.js   FBX/IFC unit detection
app/web/                 viewer UI (bundled to app/public/app.js)
launcher/                ArchCompare.exe source
installer/               Setup.exe script
dist-extras/             files copied into the package (guide, troubleshooting, notices)
build.sh                 builds everything
tools/publish.ps1        uploads code + creates the GitHub release
```

### Building a release (Linux)

Requirements: Node.js 20+, `mingw-w64`, `nsis`, `zip`, Python 3 with pip.

```bash
./build.sh
# → out/ArchCompare-Setup-<version>.exe
#   out/ArchCompare-<version>-Windows-x64-portable.zip
#   out/SHA256SUMS.txt
```

The version comes from `app/package.json`.

### Publishing a release (Windows)

`tools/publish.ps1` checks the files against `SHA256SUMS.txt`, installs Git / GitHub CLI if needed, signs in, pushes `main` and the tags, and creates (or updates) the GitHub release with the installer, the portable ZIP and the checksums:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File tools\publish.ps1 -RepoDir . -ReleaseDir out
```
(`out` must also contain `RELEASE_NOTES.md`.)

### Running from source (development)

```bash
cd app && npm ci && npm run build && node server.js --dev
# open http://127.0.0.1:47820/ in Chrome or Edge
```

## Licences

ArchCompare bundles open-source components (Node.js, three.js, meshoptimizer, web-ifc, Assimp, FBX2glTF) and the Microsoft Visual C++ runtime. See `dist-extras/LICENSES/` and the `LICENSES` folder in every installation.
