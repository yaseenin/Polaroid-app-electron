# Polaroid

Polaroid is a Windows-first desktop photo production suite built with React, TypeScript, Vite, and Electron. It combines photo editing, print-sheet layout, passport and ID-photo production, collage design, booklet imposition, arbitrary imposition, and Skycut-compatible sticker/cut-path output in one application.

The desktop app runs image processing locally. Projects and generated files are saved on the user's computer; no account or backend server is required.

## Main features

### Photo editor and print sheet builder

- Import, select, reorder, and remove photos.
- Drag and drop photos or project files into the workspace.
- Support common image files, HEIC/HEIF, and many camera RAW formats.
- Apply print-oriented auto-correction during import.
- Edit photos with per-photo adjustment settings:
  - Exposure and brightness
  - Contrast
  - Black, midpoint, and white levels
  - Highlights and shadows
  - Temperature and tint
  - Vibrance and saturation
  - Hue
  - Sharpening
  - Noise reduction
  - Vignette
- Rotate and straighten images.
- Crop freely or with Mini, Square, Wide, custom, and preset aspect ratios.
- Choose thirds, center, golden-ratio, or no crop guides.
- Use Clone Stamp to copy and retouch areas.
- Use a blur fill behind cropped or fitted artwork.
- Preview histograms and white-balance samples.
- Undo and redo adjustment, crop, and removal operations.
- Use worker-based RAW decoding and image rendering.

### Print presets and sheets

- **Mini**
- **Instax Max**
- **Polaroid 600**
- Paper sizes:
  - A4
  - 13 x 19 inch
  - 13 x 9.5 inch
- Portrait or landscape sheet orientation.
- Column-first or row-first fill order.
- Manual grid offsets and fit/print preview.
- Print-cut marks and page pagination.
- Optional job card with processed date, paper/preset details, and QR/contact information.
- PNG, JPEG, WebP, PDF, and print-preview export.
- Individual JPEG or PNG export.
- Save and restore output-directory state.

### Passport and visa studio

- Presets for:
  - India Passport - 35 x 45 mm
  - United Kingdom Passport - 35 x 45 mm
  - US Visa printed photo - 51 x 51 mm
- Custom photo dimensions.
- 4 x 6 inch, 5 x 7 inch, and A4 print sheets.
- Local face detection and pupil alignment.
- Local background removal and hair/matte refinement.
- Custom background colours and transparent background support.
- Manual mask erase and bucket erase tools.
- Mask contraction and edge softness controls.
- Zoom and pan for precise cropping.
- Automatic or manual photo spacing.
- Copy quantity by selected photo or uniform quantity.
- Alignment tools and selected-photo management.
- Print, PNG, and PDF output at 300 DPI.

Passport requirements vary by country and application office. The built-in presets are production conveniences, not a guarantee of acceptance. Verify current official requirements before submitting prints.

### ID card studio

- Import front and back card images or PDF pages.
- Extract and position front/back artwork.
- Automatic card detection and perspective-correction workflow.
- Orientation, gap, margin, bleed, and card-size controls.
- Rotation, pan, zoom, edge fit, stretch, and crop tools.
- Text, shape, and image design layers.
- Alignment and distribution controls.
- Front-and-back duplex production.
- Printer profiles for flip edge, back rotation, scale, offsets, and mirroring.
- PDF, PNG, and direct print output.
- Bulk matching through CSV records and an image folder.
- Recent job history and duplex calibration support.

### Collage editor

- Create a collage from photos in the main workspace.
- Choose PNG or JPEG output.
- Configure paper size and orientation.
- Generate layouts and shuffle photos.
- Resize, rotate, and position selected photos.
- Adjust collage spacing and background.
- Save the rendered collage as an image.

### Booklet maker

- Import PDF files.
- Preview all source pages.
- Drag pages to reorder the booklet sequence.
- Insert blank pages and remove pages.
- Book view and imposed-sheet view.
- Animated page-turn preview.
- A3-landscape saddle-stitch imposition for A4 output.
- Optional edge-to-edge output and separate-side PDFs.
- Export a high-quality imposed PDF.
- Open the booklet in the default PDF viewer for printing.

### Imposition builder

- Create and edit custom imposition documents.
- Add text, shapes, images, and PDF assets.
- Use millimetres or inches.
- Select standard or custom paper sizes.
- Configure margins, bleed, resolution, and printable area.
- Duplicate, distribute, align, rotate, lock, and layer objects.
- Add horizontal and vertical guide lines.
- Use grid, ruler, and cut-mark controls.
- Run preflight checks before export.
- Export RGB print-ready PDFs.
- Save and reopen imposition projects.

Preflight currently warns that PDF/X, CMYK output, and embedded ICC profiles are not guaranteed. PDF pages are not currently supported as embedded output assets.

### Skycut camera-cut workspace

- Arrange print artwork and generated cut paths on physical sheet sizes.
- Sheet presets: A4, A3, 4 x 6 inch, 12 x 18 inch, and 13 x 19 inch.
- Import print images and SCUT/SCUT6-style project data.
- Select image cut contours and preview cut paths.
- Support transparent artwork contour detection.
- Configure sticker size, sheet margins, pass count, and contour offsets.
- Scale cut paths independently on X and Y.
- Shift cut-only geometry independently from print artwork.
- Arrange placements as arrays or custom layouts.
- Support rotations, locking, duplication, sorting, and layer controls.
- Add inward-facing registration marks.
- Export print PDFs and .PLT cutting output.
- Export multiple queued jobs to a folder.
- Watch a hot folder for PNG, JPG, JPEG, and WebP artwork.
- Save and reopen Skycut projects.

The cutter workspace exports geometric output. Physical blade depth, pressure, and speed must be configured and tested on the cutter itself. Registration and camera recognition require a controlled cutter test.

## Supported input

### Main photo editor

Common browser-readable images are accepted, including JPG/JPEG, PNG, and WebP. HEIC/HEIF and the following RAW filename types are also recognized:

`CRW, CR2, CR3, NEF, NRW, ARW, SRF, SR2, RAF, RW2, RWL, ORF, ORI, PEF, SRW, DNG, IIQ, 3FR, FFF, MOS, MRW, KDC, DCR, DCS, ERF, MEF, X3F, ARI`

RAW, HEIC, and HEIF support depends on the platform and successful decoding. HEIC/HEIF selection in the desktop app requires a readable source path.

### Other tools

- Passport/ID, collage, and imposition tools: JPG, PNG, and WebP where applicable.
- ID card and booklet tools: JPG, PNG, WebP, and PDF.
- Skycut hot-folder: PNG, JPG, JPEG, and WebP.
- Skycut projects: application JSON project files.
- Print/export: PNG, JPEG, WebP, PDF, and PLT.

## Export formats

| Format | Purpose |
| --- | --- |
| PNG | Individual images and high-quality raster sheets |
| JPEG | Individual images and compact print-sheet output |
| WebP | Browser-friendly raster sheet output |
| PDF | Print-ready sheets, cards, booklets, imposed layouts, and Skycut print sheets |
| PLT | C24/Skycut-compatible cutting geometry |
| `.polaroid.json` / JSON | Self-contained or referenced Polaroid project files |
| `.scut` project JSON | Skycut workspace project data |

PDF export is generally raster-based in the photo and card workflows. Imposition export renders configured objects and vectors and includes an RGB preflight warning.

## Requirements

### Required for development

- Windows 10 or Windows 11 recommended
- Node.js 18 or newer
- npm 9 or newer
- Git, for source checkout
- Internet access on first asset preparation if MediaPipe models are not already present

### Printer and cutter considerations

- A Windows printer driver is required for direct print workflows.
- Check the printer's paper size, orientation, duplex, and flip-edge configuration.
- Skycut export is geometry-only; blade and pressure values are not encoded into generated files.

## Install and run

```powershell
git clone https://github.com/yaseenin/Polaroid-app-electron.git
cd Polaroid-app-electron
npm install
```

The predev and prebuild scripts copy MediaPipe WASM assets into `public/mediapipe/wasm`. If the face-detection and selfie-segmentation models are missing, the script downloads them from Google's MediaPipe model storage.

### Development mode

```powershell
npm run dev
```

Vite starts the React renderer and Electron main process. The repository also includes [Launch Polaroid.bat](<Launch Polaroid.bat>) as a Windows convenience launcher.

### Preview the web build

```powershell
npm run preview
```

### Build the desktop application

```powershell
npm run build
```

This runs TypeScript compilation, prepares vision assets, creates the Vite/Electron build, and invokes Electron Builder. The package configuration targets a portable 64-bit Windows executable named `Polaroid-Portable.exe`.

Build artifacts are written to:

- `dist/` - renderer output
- `dist-electron/` - Electron main and preload output
- `release/` - packaged desktop application

The existing `electron-builder.json5` contains alternative sample targets and package metadata and should be synchronized with `package.json` before changing distribution formats.

## Keyboard shortcuts

| Shortcut | Action |
| --- | --- |
| `Ctrl+O` | Open project |
| `Ctrl+S` | Save project |
| `Ctrl+P` | Open print preview |
| `Ctrl+Z` | Undo |
| `Ctrl+Shift+Z` | Redo |
| `Ctrl+Y` | Redo |
| `I` | Enable or enter image import workflow |
| `C` | Enter crop workflow |
| `R` | Straighten/rotate workflow |
| `Delete` / `Backspace` | Remove the selected photo |
| `Escape` | Exit crop or close the active editor behavior |
| `Enter` | Confirm an editable crop, where active |
| `Arrow Left` / `Arrow Right` | Move between photos |

On macOS-style Electron key handling, `Ctrl` may also map to `Cmd` for the common file and history commands.

## Projects and autosave

Polaroid project files are JSON documents with the `.polaroid.json` download fallback or a native file location selected in the desktop app.

A project stores:

- Photo names and source paths
- Optional embedded photo data
- Per-photo adjustments
- Crop and rotation state
- Clone Stamp strokes
- Selected photo
- Preset and paper size
- Export format, page count, orientation, and fill order
- Job-card setting
- Grid offset
- Fill/blur setting
- Received timestamps and copy counts

Autosave runs every five minutes when the project becomes dirty and contains photos:

- Next to the photo folder when the desktop bridge can determine a source folder.
- In browser storage when no safe folder or desktop bridge is available.

Use **Recover Autosave** or **File > Recover Autosave** after a crash or unexpected close.

## Privacy and data

- Photo decoding and image processing occur locally in the Electron/React app.
- No remote image-upload service is used for the core editor.
- MediaPipe models and WASM assets are prepared or downloaded locally.
- Project files and exports remain on the user's computer unless the user chooses to share them.
- The job-card contact card includes BMS Prints contact details and QR content. It is part of the built-in export behavior.

## Architecture

```text
src/
  App.tsx                 Main photo-editor workspace
  App.css                 Main application styles
  components/             Specialized production workspaces
  engine/                 Card layout and pixel-processing engine
  hooks/                  Project, autosave, crop, and zoom state
  lib/                    Shared utilities and production logic
  types.ts                Cross-component data types

electron/
  main.ts                 Electron windows, menus, IPC, printers, exports
  preload.ts              Context-isolated desktop bridge

public/
  mediapipe/              Local vision WASM and ML models

scripts/
  prepare-vision-assets.mjs
                          Copies WASM assets and downloads missing models
```

Key implementation areas:

- `polaroidEngine.ts`: presets, adjustment operations, sheet geometry, QR/job cards, and card rendering.
- `renderProcessed.ts` and `processWorker.ts`: preview/export processing and worker pooling.
- `passportBackgroundRemoval.ts`, `passportFaceDetection.ts`, and `passportHairRefinement.ts`: local portrait processing.
- `impositionDocument.ts`, `impositionLayout.ts`, `impositionPdf.ts`, and `impositionCutMarks.ts`: imposition data and PDF output.
- `skycutBezier.ts`, `skycutProduction.ts`, and the Skycut workspace: contour fitting and cutting geometry.
- `flashraw`: RAW decoding and image processing.
- `pdf-lib` and `pdfjs-dist`: PDF creation and PDF preview/import.
- `clipper-lib`: geometric contour operations.
- `@mediapipe/tasks-vision` and OpenCV.js: local vision and image-processing support.

Electron exposes native file dialogs, disk streaming, project save/open operations, printer APIs, print preview, autosave, PDF saving, and Skycut hot-folder handling through `window.polaroidEngine`. The preload bridge keeps Node integration out of the renderer.

## Scripts

| Command | Description |
| --- | --- |
| `npm run dev` | Prepare assets and start Electron/Vite development mode |
| `npm run build` | Prepare assets, compile TypeScript, build, and package |
| `npm run lint` | Run ESLint for TypeScript/TSX sources |
| `npm run preview` | Preview the built Vite renderer |

`predev` and `prebuild` automatically run `scripts/prepare-vision-assets.mjs`.

## Troubleshooting

### MediaPipe model or WASM errors

Delete only the affected generated files if they are incomplete, then run:

```powershell
npm run dev
```

The asset preparation script recreates the WASM directory and downloads missing models. Internet access is needed for a first download.

### HEIC or RAW image does not open

- Use the desktop native file picker so the app receives a source path.
- Confirm that the file is not corrupted.
- Export a normal JPEG/PNG copy from your camera utility if decoding still fails.

### Print sheet is misplaced

- Verify portrait/landscape orientation.
- Check the printer paper size and selected paper preset.
- Use grid offsets and the print preview before final production.
- Calibrate the printer through the ID card printer-profile tools for duplex jobs.

### PDF booklet prints in the wrong order

- Use the application's duplex/short-edge instructions.
- Confirm the PDF viewer and printer driver's flip-edge setting.
- Print a two-sheet test copy before a large job.

### Clear application cache

Open **Help > Clear Cache** in the desktop menu. This clears Chromium cache files but does not delete projects or autosaves.

## License

No license file is currently included in this repository. Use and redistribution should be reviewed with the project owner before publishing or distributing the application.
