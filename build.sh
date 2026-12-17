#!/usr/bin/env bash
# Builds ArchCompare for Windows x64 on Linux.
# Needs: node/npm, mingw-w64 (x86_64-w64-mingw32-gcc, windres), nsis (makensis), zip.
# Output: out/ArchCompare-Setup-<ver>.exe and out/ArchCompare-<ver>-Windows-x64-portable.zip
set -euo pipefail
cd "$(dirname "$0")"
ROOT=$(pwd)
VER=$(node -p "require('./app/package.json').version")
NODE_WIN=24.24.0          # Node.js LTS runtime bundled for Windows (npm package node-win-x64)
MSVC_RT=14.51.36231       # Microsoft VC++ runtime DLLs for FBX2glTF (PyPI package msvc-runtime)
BUILD=$ROOT/build; DIST=$BUILD/dist/ArchCompare; OUT=$ROOT/out
rm -rf "$BUILD/dist" "$OUT" && mkdir -p "$DIST" "$OUT" "$BUILD/cache"

echo "== 1/6 viewer bundle"
(cd app && npm ci --no-audit --no-fund && npm run build)

echo "== 2/6 launcher"
printf '#define VER_COMMA %s,0\n#define VER_STR "%s"\n' "$(echo "$VER" | tr . ,)" "$VER" > "$BUILD/version.h"
x86_64-w64-mingw32-windres --include-dir "$BUILD" --include-dir launcher launcher/launcher.rc -O coff -o "$BUILD/launcher.res"
x86_64-w64-mingw32-gcc -O2 -s -municode -mwindows launcher/launcher.c "$BUILD/launcher.res" -lshlwapi -o "$DIST/ArchCompare.exe"

echo "== 3/6 runtime (Node.js $NODE_WIN for Windows)"
if [ ! -f "$BUILD/cache/node.exe" ]; then
  (cd "$BUILD/cache" && npm pack "node-win-x64@$NODE_WIN" --silent && tar xzf "node-win-x64-$NODE_WIN.tgz" && cp package/bin/node.exe node.exe)
fi
mkdir -p "$DIST/runtime" && cp "$BUILD/cache/node.exe" "$DIST/runtime/"

echo "== 4/6 app + production dependencies"
mkdir -p "$DIST/app"
cp -r app/server.js app/package.json app/package-lock.json app/lib app/public "$DIST/app/"
(cd "$DIST/app" && npm ci --omit=dev --ignore-scripts --no-audit --no-fund)
rm -rf "$DIST/app/node_modules/fbx2gltf/bin/Linux" "$DIST/app/node_modules/fbx2gltf/bin/Darwin" "$DIST/app/node_modules/@esbuild"
rm -f "$DIST"/app/node_modules/web-ifc/web-ifc.wasm "$DIST"/app/node_modules/web-ifc/web-ifc-mt.wasm \
      "$DIST"/app/node_modules/web-ifc/web-ifc-api.js "$DIST"/app/node_modules/web-ifc/web-ifc-api-iife.js
if [ ! -d "$BUILD/cache/msvc" ]; then
  (cd "$BUILD/cache" && pip download --quiet --no-deps --platform win_amd64 --only-binary=:all: "msvc-runtime==$MSVC_RT" -d msvcwhl \
    && python3 -m zipfile -e msvcwhl/msvc_runtime-*.whl msvc)
fi
RT=$(echo "$BUILD"/cache/msvc/msvc_runtime-*.data/data/Scripts)
cp "$RT/msvcp140.dll" "$RT/vcruntime140.dll" "$RT/vcruntime140_1.dll" "$DIST/app/node_modules/fbx2gltf/bin/Windows_NT/"

echo "== 5/6 docs, samples, licences"
cp -r Samples "$DIST/"
cp -r dist-extras/* "$DIST/"
cp "$(echo "$BUILD"/cache/msvc/msvc_runtime-*.dist-info/licenses/LICENSE)" "$DIST/LICENSES/Microsoft-VC-Runtime-LICENSE.txt"
cp app/node_modules/three/LICENSE "$DIST/LICENSES/three.js-LICENSE.txt"
cp "$DIST/app/node_modules/gltfpack/LICENSE.md" "$DIST/LICENSES/gltfpack-meshoptimizer-LICENSE.txt"
cp "$DIST/app/node_modules/web-ifc/LICENSE.md" "$DIST/LICENSES/web-ifc-LICENSE.txt"
cp "$DIST/app/node_modules/assimpjs/dist/license.assimp.txt" "$DIST/LICENSES/assimp-LICENSE.txt"
cp "$DIST/app/node_modules/assimpjs/dist/license.assimpjs.txt" "$DIST/LICENSES/assimpjs-LICENSE.txt"
cp "$DIST/app/node_modules/fbx2gltf/LICENSE" "$DIST/LICENSES/FBX2glTF-LICENSE.txt"
find "$DIST" -name "*.txt" -o -name "*.cmd" | while read -r f; do sed -i 's/\r\?$/\r/' "$f"; done

echo "== 6/6 installer + portable zip"
makensis -V2 -DVERSION="$VER" -DSRC="$DIST" -DOUT="$OUT/ArchCompare-Setup-$VER.exe" installer/ArchCompare.nsi
rm -f "$OUT/ArchCompare-$VER-Windows-x64-portable.zip"
(cd "$BUILD/dist" && zip -q -r -9 "$OUT/ArchCompare-$VER-Windows-x64-portable.zip" ArchCompare)
(cd "$OUT" && sha256sum "ArchCompare-Setup-$VER.exe" "ArchCompare-$VER-Windows-x64-portable.zip" > SHA256SUMS.txt)
ls -la "$OUT"
