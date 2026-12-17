## ArchCompare 1.0.0: first release

Offline, split-screen comparison of architecture design options for client presentations. Windows 10 / 11 (64-bit).

### Install
Download **`ArchCompare-Setup-1.0.0.exe`** below, double-click it, then click **Next → Install → Finish**.
No administrator rights or internet needed. You get a desktop icon, a Start-menu entry and an uninstaller (Settings › Apps).

If Windows says *"Windows protected your PC"*, click **More info → Run anyway**. The installer is not code-signed yet.

### What's included
- Split view with a draggable divider and one shared camera; left-only / right-only / swap
- Imports FBX, OBJ, IFC, glTF/GLB, DAE, 3DS, STL; units detected from FBX and IFC
- One-time optimization of large models (meshopt compression); only the two models on screen stay in memory
- Live update when a source model is re-exported
- Presentation mode: saved views, clicker / arrow-key navigation, reveal animation, logo and title, blank screen
- Sun by time of day and date; sky / studio backgrounds; 4K screenshots
- Automatic graphics detection, with quality levels for dedicated and integrated GPUs; adaptive resolution while moving
- Installer option to run on the high-performance graphics card on dual-GPU laptops
- Sample project: an existing house plus two design options on the same plot

### Files
| File | Use |
|---|---|
| `ArchCompare-Setup-1.0.0.exe` | **Installer (recommended)** |
| `ArchCompare-1.0.0-Windows-x64-portable.zip` | No-install version: extract and run `ArchCompare.exe` |
| `SHA256SUMS.txt` | Checksums |

### Known limitations
- Not code-signed yet, so expect the SmartScreen warning described above.
- Native SketchUp (.skp), Revit (.rvt), Rhino (.3dm) and ArchiCAD files must be exported to FBX / OBJ / IFC first.
- Source files above about 2 GB skip the optimizer and need a powerful PC.
