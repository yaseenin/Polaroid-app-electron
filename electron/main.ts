import { app, BrowserWindow, dialog, ipcMain, Menu, protocol, net, session, shell, type MenuItemConstructorOptions } from 'electron'
import { PDFDocument, degrees, rgb, LineCapStyle } from 'pdf-lib'
import { execFile, spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import type { FSWatcher, Stats } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { formatDateTimeForFilename } from '../src/lib/fileTimestamp'

protocol.registerSchemesAsPrivileged([
  {
    scheme: 'polaroid-file',
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      stream: true,
    },
  },
])

const __dirname = path.dirname(fileURLToPath(import.meta.url))
process.env.APP_ROOT = path.join(__dirname, '..')

export const VITE_DEV_SERVER_URL = process.env['VITE_DEV_SERVER_URL']
export const MAIN_DIST = path.join(process.env.APP_ROOT, 'dist-electron')
export const RENDERER_DIST = path.join(process.env.APP_ROOT, 'dist')

function getAppIconPath() {
  const iconFile = process.platform === 'win32' ? 'Polaroid icon.ico' : 'Polaroid icon.png'
  return path.join(app.getAppPath(), 'assets', iconFile)
}

let win: BrowserWindow | null

type PdfExportPage = {
  width: number
  height: number
  images: Array<{ buffer: ArrayBuffer; x: number; y: number; width: number; height: number; rotationDeg?: number }>
  lines: Array<{ x1: number; y1: number; x2: number; y2: number; width: number; color?: string; dashArray?: number[]; lineCap?: 'square' }>
  vectors?: Array<{ path: string; fill: string | null; stroke: string | null; strokeWidth: number; dashArray?: number[] }>
  text?: Array<{ text: string; x: number; y: number; fontSize: number; color: string; rotationDeg: number; centerX: number; centerY: number }>
}

type SaveExportPayload = {
  buffers?: ArrayBuffer[]
  dataUrls?: string[]
  defaultName: string
  format?: string
  dpi?: number
  pdfPages?: PdfExportPage[]
}

type PrintPreviewPayload = {
  pages: PdfExportPage[]
  dpi: number
  duplexMode?: 'simplex' | 'shortEdge' | 'longEdge'
}

type PrinterPaperSize = { name: string; width: number; height: number }
type PrintJobOptions = {
  printerName: string
  paperWidth: number
  paperHeight: number
  copies: number
  color: boolean
  collate: boolean
  duplexMode: 'simplex' | 'shortEdge' | 'longEdge'
}
type PrinterConfiguration = {
  paperSize?: string | null
  paperWidth?: number | null
  paperHeight?: number | null
  orientation?: 'portrait' | 'landscape' | null
  color?: boolean | null
  duplexMode?: 'simplex' | 'shortEdge' | 'longEdge' | null
}
type PrinterPreferenceInput = PrinterPaperSize & { orientation: 'portrait' | 'landscape' }

let printPreviewWindow: BrowserWindow | null = null
let skycutHotFolderWatcher: FSWatcher | null = null
let skycutHotFolderPath: string | null = null
const skycutHotFolderPending = new Set<string>()

// ---- DPI metadata injection for raster exports ----

const crc32Table = new Uint32Array(256)
for (let i = 0; i < 256; i++) {
  let c = i
  for (let j = 0; j < 8; j++) {
    c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1)
  }
  crc32Table[i] = c
}

function crc32(buf: Buffer): number {
  let crc = 0xFFFFFFFF
  for (let i = 0; i < buf.length; i++) {
    crc = crc32Table[(crc ^ buf[i]) & 0xFF] ^ (crc >>> 8)
  }
  return (crc ^ 0xFFFFFFFF) >>> 0
}

function injectPngDpi(buffer: Buffer, dpi: number): Buffer {
  const ppm = Math.round(dpi * 39.3700787) // pixels per meter

  const signature = buffer.subarray(0, 8)
  const rest = buffer.subarray(8)

  // Find end of IHDR chunk to insert pHys after it
  let offset = 0
  let ihdrEnd = 0
  while (offset + 8 <= rest.length) {
    const length = rest.readUInt32BE(offset)
    const type = rest.subarray(offset + 4, offset + 8).toString('latin1')
    const chunkEnd = offset + 12 + length
    if (type === 'IHDR') {
      ihdrEnd = chunkEnd
      break
    }
    offset = chunkEnd
  }

  const data = Buffer.alloc(9)
  data.writeUInt32BE(ppm, 0)
  data.writeUInt32BE(ppm, 4)
  data[8] = 1 // unit specifier: meter

  const type = Buffer.from('pHys')
  const length = Buffer.alloc(4)
  length.writeUInt32BE(9, 0)

  const crcInput = Buffer.concat([type, data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(crcInput), 0)

  const pHysChunk = Buffer.concat([length, type, data, crc])

  return Buffer.concat([signature, rest.subarray(0, ihdrEnd), pHysChunk, rest.subarray(ihdrEnd)])
}

function injectJpegDpi(buffer: Buffer, dpi: number): Buffer {
  const app0Data = Buffer.alloc(14)
  app0Data.write('JFIF\0', 0, 'latin1')
  app0Data[5] = 1 // version major
  app0Data[6] = 1 // version minor
  app0Data[7] = 1 // density units: 1 = dots per inch
  app0Data.writeUInt16BE(dpi, 8) // Xdensity
  app0Data.writeUInt16BE(dpi, 10) // Ydensity
  app0Data[12] = 0 // thumbnail width
  app0Data[13] = 0 // thumbnail height

  const app0Length = Buffer.alloc(2)
  app0Length.writeUInt16BE(16, 0) // 2 (length field) + 14 (data)

  const app0Segment = Buffer.concat([Buffer.from([0xFF, 0xE0]), app0Length, app0Data])

  if (buffer.length >= 2 && buffer[0] === 0xFF && buffer[1] === 0xD8) {
    if (buffer.length >= 4 && buffer[2] === 0xFF && buffer[3] === 0xE0) {
      // APP0 already exists, replace it
      const existingLength = buffer.readUInt16BE(4)
      const existingEnd = 4 + existingLength
      return Buffer.concat([app0Segment, buffer.subarray(existingEnd)])
    }
    // Insert APP0 after SOI
    return Buffer.concat([buffer.subarray(0, 2), app0Segment, buffer.subarray(2)])
  }

  return buffer
}

import { createRequire } from 'node:module'
import { Worker } from 'node:worker_threads'

const require = createRequire(import.meta.url)

function convertHeicInWorker(filePath: string, cachedPath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const heicConvertPath = require.resolve('heic-convert')
    const workerCode = `
      const { parentPort, workerData } = require('node:worker_threads');
      const fs = require('node:fs');
      const heicConvert = require(workerData.heicConvertPath);
      (async () => {
        const inputBuffer = await fs.promises.readFile(workerData.filePath);
        const outputBuffer = await heicConvert({
          buffer: inputBuffer,
          format: 'JPEG',
          quality: 0.95,
        });
        await fs.promises.writeFile(workerData.cachedPath, outputBuffer);
        parentPort.postMessage({ ok: true });
      })().catch((err) => {
        parentPort.postMessage({ ok: false, error: err instanceof Error ? err.message : String(err) });
      });
    `
    const worker = new Worker(workerCode, {
      eval: true,
      workerData: { filePath, cachedPath, heicConvertPath },
    })
    worker.once('message', (msg: { ok: boolean; error?: string }) => {
      if (msg.ok) resolve()
      else reject(new Error(msg.error || 'HEIC conversion failed'))
    })
    worker.once('error', reject)
    worker.once('exit', (code) => {
      if (code !== 0) reject(new Error(`HEIC worker exited with code ${code}`))
    })
  })
}

function convertHeicWithWinRT(filePath: string, cachedPath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const psScript = `
      Add-Type -AssemblyName System.Runtime.WindowsRuntime
      $asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation\`1' })[0]
      function Await($WinRtTask, $ResultType) {
        $asTask = $asTaskGeneric.MakeGenericMethod($ResultType)
        $netTask = $asTask.Invoke($null, @($WinRtTask))
        $netTask.Wait(-1) | Out-Null
        $netTask.Result
      }
      [Windows.Storage.StorageFile,Windows.Storage,ContentType=WindowsRuntime] | Out-Null
      [Windows.Graphics.Imaging.BitmapDecoder,Windows.Graphics,ContentType=WindowsRuntime] | Out-Null
      [Windows.Graphics.Imaging.BitmapEncoder,Windows.Graphics,ContentType=WindowsRuntime] | Out-Null
      $srcFile = Await ([Windows.Storage.StorageFile]::GetFileFromPathAsync($env:HEIC_SRC)) ([Windows.Storage.StorageFile])
      $srcStream = Await ($srcFile.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
      $decoder = Await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($srcStream)) ([Windows.Graphics.Imaging.BitmapDecoder])
      $pixelData = Await ($decoder.GetPixelDataAsync()) ([Windows.Graphics.Imaging.PixelDataProvider])
      $bytes = $pixelData.DetachPixelData()
      $dstFolder = Await ([Windows.Storage.StorageFolder]::GetFolderFromPathAsync((Split-Path -Parent $env:HEIC_DST))) ([Windows.Storage.StorageFolder])
      $dstFile = Await ($dstFolder.CreateFileAsync((Split-Path -Leaf $env:HEIC_DST), [Windows.Storage.CreationCollisionOption]::ReplaceExisting)) ([Windows.Storage.StorageFile])
      $dstStream = Await ($dstFile.OpenAsync([Windows.Storage.FileAccessMode]::ReadWrite)) ([Windows.Storage.Streams.IRandomAccessStream])
      $encoder = Await ([Windows.Graphics.Imaging.BitmapEncoder]::CreateAsync([Windows.Graphics.Imaging.BitmapEncoder]::JpegEncoderId, $dstStream)) ([Windows.Graphics.Imaging.BitmapEncoder])
      $encoder.SetPixelData($decoder.BitmapPixelFormat, $decoder.BitmapAlphaMode, $decoder.PixelWidth, $decoder.PixelHeight, $decoder.DpiX, $decoder.DpiY, $bytes)
      $flushTask = $encoder.FlushAsync()
      [System.WindowsRuntimeSystemExtensions]::AsTask($flushTask).Wait(-1) | Out-Null
      $dstStream.Dispose()
      $srcStream.Dispose()
    `
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psScript], {
      env: { ...process.env, HEIC_SRC: filePath, HEIC_DST: cachedPath },
      windowsHide: true,
    })
    let stderr = ''
    child.stderr.on('data', (chunk: Buffer) => { stderr += String(chunk) })
    child.on('error', reject)
    child.on('close', (code: number | null) => {
      if (code === 0 && fs.existsSync(cachedPath)) resolve()
      else reject(new Error(stderr || `WinRT HEIC conversion exited with code ${code}`))
    })
  })
}

const MAX_HEIC_CONCURRENCY = 2
let activeHeicConversions = 0
const heicWaitQueue: Array<() => void> = []
const heicInFlight = new Map<string, Promise<string>>()

function acquireHeicSlot(): Promise<void> {
  if (activeHeicConversions < MAX_HEIC_CONCURRENCY) {
    activeHeicConversions++
    return Promise.resolve()
  }
  return new Promise((resolve) => {
    heicWaitQueue.push(() => {
      activeHeicConversions++
      resolve()
    })
  })
}

function releaseHeicSlot() {
  activeHeicConversions = Math.max(0, activeHeicConversions - 1)
  const next = heicWaitQueue.shift()
  if (next) next()
}

async function convertHeicToJpegCached(filePath: string): Promise<string> {
  const cacheDir = path.join(os.tmpdir(), 'polaroid_heic_cache')

  if (!fs.existsSync(cacheDir)) {
    fs.mkdirSync(cacheDir, { recursive: true })
  }

  const stat = fs.statSync(filePath)

  // Use the full source path to prevent collisions between different files.
  const cacheKey = createHash('sha256')
    .update(`${path.resolve(filePath).toLowerCase()}_${stat.size}_${stat.mtimeMs}`)
    .digest('hex')

  const cachedPath = path.join(cacheDir, `${cacheKey}.jpg`)

  if (fs.existsSync(cachedPath)) {
    if (fs.statSync(cachedPath).size > 0) {
      return cachedPath
    }

    fs.unlinkSync(cachedPath)
  }

  const pending = heicInFlight.get(cacheKey)
  if (pending) {
    return pending
  }

  const run = (async () => {
    await acquireHeicSlot()
    try {
      if (fs.existsSync(cachedPath) && fs.statSync(cachedPath).size > 0) {
        return cachedPath
      }

      if (process.platform === 'darwin') {
        const res = spawnSync('/usr/bin/sips', ['-s', 'format', 'jpeg', filePath, '--out', cachedPath], {
          encoding: 'utf8',
        })

        if (res.status === 0 && fs.existsSync(cachedPath) && fs.statSync(cachedPath).size > 0) {
          return cachedPath
        }
      }

      try {
        // Primary converter: heic-convert.
        await convertHeicInWorker(filePath, cachedPath)

        if (!fs.existsSync(cachedPath) || fs.statSync(cachedPath).size === 0) {
          throw new Error('HEIC converter produced an empty JPEG file.')
        }

        return cachedPath
      } catch (workerErr) {
        // Remove any incomplete output before trying the Windows fallback.
        if (fs.existsSync(cachedPath)) {
          fs.unlinkSync(cachedPath)
        }

        if (process.platform === 'win32') {
          try {
            await convertHeicWithWinRT(filePath, cachedPath)

            if (!fs.existsSync(cachedPath) || fs.statSync(cachedPath).size === 0) {
              throw new Error('Windows HEIC converter produced an empty JPEG file.')
            }

            return cachedPath
          } catch (winErr) {
            if (fs.existsSync(cachedPath)) {
              fs.unlinkSync(cachedPath)
            }

            throw new Error(
              `HEIC conversion failed. heic-convert: ${
                workerErr instanceof Error ? workerErr.message : String(workerErr)
              }. Windows fallback: ${
                winErr instanceof Error ? winErr.message : String(winErr)
              }`,
            )
          }
        }

        throw new Error(
          `HEIC conversion failed: ${workerErr instanceof Error ? workerErr.message : String(workerErr)}`,
        )
      }
    } finally {
      releaseHeicSlot()
      heicInFlight.delete(cacheKey)
    }
  })()

  heicInFlight.set(cacheKey, run)
  return run
}

ipcMain.handle('open-image-dialog', async () => {
  const { canceled, filePaths } = await dialog.showOpenDialog({
    title: 'Select images',
    properties: ['openFile', 'multiSelections'],
    filters: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'webp', 'heic', 'heif', 'crw', 'cr2', 'cr3', 'nef', 'nrw', 'arw', 'srf', 'sr2', 'raf', 'rw2', 'rwl', 'orf', 'ori', 'pef', 'srw', 'dng', 'iiq', '3fr', 'fff', 'mos', 'mrw', 'kdc', 'dcr', 'dcs', 'erf', 'mef', 'x3f', 'ari'] }],
  })

  if (canceled || !filePaths.length) {
    return {
      canceled: true,
      filePaths: [],
      fileModifiedTimes: [],
    }
  }

  return {
    canceled: false,
    filePaths,
    fileModifiedTimes: await Promise.all(filePaths.map(async (filePath) => {
      try {
        return (await fs.promises.stat(filePath)).mtimeMs
      } catch {
        return null
      }
    })),
  }
})

const MAX_RECENT_FILES = 10

function getRecentFilesPath() {
  return path.join(app.getPath('userData'), 'recent-projects.json')
}

function loadRecentFiles(): string[] {
  try {
    const raw = fs.readFileSync(getRecentFilesPath(), 'utf8')
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed.filter((item): item is string => typeof item === 'string')
  } catch {
    return []
  }
}

function saveRecentFiles(files: string[]) {
  try {
    fs.writeFileSync(getRecentFilesPath(), JSON.stringify(files, null, 2), 'utf8')
  } catch {
    // Ignore persistence errors
  }
}

function addRecentFile(filePath: string) {
  const lower = filePath.toLowerCase()
  if (!lower.endsWith('.json') && !lower.endsWith('.polaroid')) return
  const updated = [filePath, ...loadRecentFiles().filter((p) => p !== filePath)].slice(0, MAX_RECENT_FILES)
  saveRecentFiles(updated)
  buildAppMenu()
}

async function readProjectFile(filePath: string) {
  const project = JSON.parse(await fs.promises.readFile(filePath, 'utf8')) as {
    photos?: Array<{ name?: string; path?: string; cropApplied?: unknown; dataUrl?: string }>
  }
  if (!Array.isArray(project.photos)) {
    throw new Error('This file does not contain a valid Polaroid project.')
  }

  const photos = project.photos.map((photo) => {
    if (photo.dataUrl) {
      return { ...photo, path: photo.path ?? '', dataUrl: photo.dataUrl }
    }
    if (!photo.path || !fs.existsSync(photo.path)) {
      throw new Error(`Project photo is missing: ${photo.path ?? photo.name ?? 'unknown image'}`)
    }
    return { ...photo, path: photo.path }
  })

  return { ...project, photos }
}

ipcMain.handle('open-project', async () => {
  const { canceled, filePaths } = await dialog.showOpenDialog({
    title: 'Open Polaroid project',
    properties: ['openFile'],
    filters: [{ name: 'Polaroid Project', extensions: ['polaroid', 'json'] }],
  })

  if (canceled || !filePaths[0]) {
    return { canceled: true }
  }

  try {
    const project = await readProjectFile(filePaths[0])
    addRecentFile(filePaths[0])
    return { canceled: false, project }
  } catch (error) {
    return { canceled: false, error: error instanceof Error ? error.message : 'Unable to open project.' }
  }
})

ipcMain.handle('open-skycut-project', async () => {
  const { canceled, filePaths } = await dialog.showOpenDialog({
    title: 'Open Skycut Camera Cut project', properties: ['openFile'],
    filters: [{ name: 'Skycut Camera Cut Project', extensions: ['skycut', 'json'] }],
  })
  if (canceled || !filePaths[0]) return { canceled: true }
  try {
    const project = JSON.parse(await fs.promises.readFile(filePaths[0], 'utf8'))
    if (!project || project.app !== 'SkycutCameraCut' || typeof project.sourceDataUrl !== 'string' || !project.settings || typeof project.settings !== 'object') {
      throw new Error('This file is not a valid Skycut Camera Cut project.')
    }
    addRecentFile(filePaths[0])
    return { canceled: false, project, filePath: filePaths[0] }
  } catch (error) {
    return { canceled: false, error: error instanceof Error ? error.message : 'Unable to open Skycut project.' }
  }
})

ipcMain.handle('save-skycut-project', async (_event, payload: { project: unknown; filePath?: string }) => {
  try {
    const project = payload?.project as { app?: string; sourceDataUrl?: string; settings?: unknown } | undefined
    if (!project || project.app !== 'SkycutCameraCut' || typeof project.sourceDataUrl !== 'string' || !project.settings) {
      return { ok: false, error: 'The Skycut project data is invalid.' }
    }
    let targetPath = payload.filePath
    if (!targetPath) {
      const selection = await dialog.showSaveDialog({
        title: 'Save Skycut Camera Cut project',
        defaultPath: `Skycut Project ${formatDateTimeForFilename()}.skycut`,
        filters: [{ name: 'Skycut Camera Cut Project', extensions: ['skycut'] }],
      })
      if (selection.canceled || !selection.filePath) return { ok: false, canceled: true }
      targetPath = selection.filePath.toLowerCase().endsWith('.skycut') ? selection.filePath : `${selection.filePath}.skycut`
    }
    await fs.promises.writeFile(targetPath, JSON.stringify(payload.project, null, 2), 'utf8')
    addRecentFile(targetPath)
    return { ok: true, filePath: targetPath }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : 'Unable to save Skycut project.' }
  }
})

ipcMain.handle('add-recent-file', (_event, filePath: string) => {
  if (typeof filePath === 'string' && filePath.length > 0) {
    addRecentFile(filePath)
  }
})

ipcMain.handle(
  'export-edited-images',
  async (_event, payload: { files: Array<{ fileName: string; dataUrl: string }> }) => {
    const { canceled, filePaths } = await dialog.showOpenDialog({
      title: 'Choose folder for edited images',
      properties: ['openDirectory', 'createDirectory'],
    })

    if (canceled || !filePaths[0]) {
      return { ok: false, canceled: true }
    }

    const targetDir = filePaths[0]
    try {
      for (const file of payload.files) {
        const base64 = file.dataUrl.replace(/^data:image\/\w+;base64,/, '')
        const outPath = path.join(targetDir, file.fileName)
        await fs.promises.writeFile(outPath, Buffer.from(base64, 'base64'))
      }
      return { ok: true, dir: targetDir, count: payload.files.length }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : 'Unable to export edited images.' }
    }
  },
)

ipcMain.handle('save-project', async (_event, project: unknown) => {
  try {
    const { canceled, filePath } = await dialog.showSaveDialog({
      title: 'Save Polaroid project',
      defaultPath: `Polaroid Project ${formatDateTimeForFilename()}.json`,
      filters: [
        { name: 'JSON Project', extensions: ['json'] },
        { name: 'Polaroid Project', extensions: ['polaroid'] },
      ],
    })

    if (canceled || !filePath) {
      return { ok: false, canceled: true }
    }

    const lowerPath = filePath.toLowerCase()
    const normalizedPath =
      lowerPath.endsWith('.json') || lowerPath.endsWith('.polaroid') ? filePath : `${filePath}.json`
    await fs.promises.writeFile(normalizedPath, JSON.stringify(project, null, 2), 'utf8')
    addRecentFile(normalizedPath)
    return { ok: true, filePath: normalizedPath }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : 'Unable to save the project.' }
  }
})

ipcMain.handle('autosave-project', async (_event, payload: { dir: string; fileName: string; project: unknown }) => {
  try {
    const targetDir = payload.dir
    if (!fs.existsSync(targetDir)) {
      await fs.promises.mkdir(targetDir, { recursive: true })
    }
    const targetPath = path.join(targetDir, payload.fileName)
    await fs.promises.writeFile(targetPath, JSON.stringify(payload.project, null, 2), 'utf8')
    return { ok: true, filePath: targetPath }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : 'Autosave failed.' }
  }
})

function pdfColorFromHex(value?: string) {
  const match = value?.match(/^#([\da-f]{2})([\da-f]{2})([\da-f]{2})$/i)
  if (!match) return rgb(0, 0, 0)
  return rgb(
    Number.parseInt(match[1], 16) / 255,
    Number.parseInt(match[2], 16) / 255,
    Number.parseInt(match[3], 16) / 255,
  )
}

ipcMain.handle('save-export', async (_event, payload: SaveExportPayload) => {
  try {
    const format = payload.format ?? 'png'
    const extension = format === 'jpeg' ? 'jpg' : format === 'pdf' ? 'pdf' : format === 'webp' ? 'webp' : 'png'
    const defaultName = payload.defaultName.endsWith(`.${extension}`) ? payload.defaultName : `${payload.defaultName.replace(/\.[^.]+$/, '') || 'export'}.${extension}`

    const { canceled, filePath } = await dialog.showSaveDialog({
      title: 'Save print sheet',
      defaultPath: defaultName,
      filters: [{
        name: format === 'pdf' ? 'PDF Document' : format === 'jpeg' ? 'JPEG Image' : format === 'webp' ? 'WebP Image' : 'PNG Image',
        extensions: [extension],
      }],
    })

    if (canceled || !filePath) {
      return { ok: false, canceled: true }
    }

    const normalizedPath = filePath.toLowerCase().endsWith(`.${extension}`) ? filePath : `${filePath}.${extension}`

    // Convert buffers or dataUrls into Buffer array
    let nodeBuffers: Buffer[] = []
    if (Array.isArray(payload.buffers) && payload.buffers.length > 0) {
      nodeBuffers = payload.buffers.map((buf) => Buffer.from(buf))
    } else if (Array.isArray(payload.dataUrls) && payload.dataUrls.length > 0) {
      nodeBuffers = payload.dataUrls.map((dataUrl) => {
        const matches = dataUrl.match(/^data:image\/[^;]+;base64,(.+)$/)
        const base64 = matches ? matches[1] : dataUrl.replace(/^data:image\/.*;base64,/, '')
        return Buffer.from(base64, 'base64')
      })
    }

    if (nodeBuffers.length === 0 && !(format === 'pdf' && payload.pdfPages?.length)) {
      return { ok: false, error: 'No image data to save.' }
    }

    if (format === 'pdf') {
      const pdfDoc = await PDFDocument.create()
      pdfDoc.setTitle(payload.defaultName.replace(/\.pdf$/i, ''))
      pdfDoc.setCreator('Polaroid Imposition Builder')
      pdfDoc.setProducer('Polaroid App')
      const pointsPerPixel = 72 / Math.max(1, payload.dpi ?? 300)

      if (payload.pdfPages?.length) {
        for (const pageData of payload.pdfPages) {
          const pageWidth = pageData.width * pointsPerPixel
          const pageHeight = pageData.height * pointsPerPixel
          const page = pdfDoc.addPage([pageWidth, pageHeight])
          page.drawRectangle({
            x: 0,
            y: 0,
            width: pageWidth,
            height: pageHeight,
            color: rgb(1, 1, 1),
          })

          for (const imageData of pageData.images) {
            const imageBuffer = Buffer.from(imageData.buffer)
            const image = imageBuffer[0] === 0x89 && imageBuffer[1] === 0x50
              ? await pdfDoc.embedPng(imageBuffer)
              : await pdfDoc.embedJpg(imageBuffer)
            const rotation = -(imageData.rotationDeg ?? 0) * Math.PI / 180
            const imageWidth = imageData.width * pointsPerPixel
            const imageHeight = imageData.height * pointsPerPixel
            const centerX = (imageData.x + imageData.width / 2) * pointsPerPixel
            const centerY = pageHeight - (imageData.y + imageData.height / 2) * pointsPerPixel
            page.drawImage(image, {
              x: centerX - (imageWidth / 2 * Math.cos(rotation) - imageHeight / 2 * Math.sin(rotation)),
              y: centerY - (imageWidth / 2 * Math.sin(rotation) + imageHeight / 2 * Math.cos(rotation)),
              width: imageWidth,
              height: imageHeight,
              rotate: degrees(-(imageData.rotationDeg ?? 0)),
            })
          }

          for (const line of pageData.lines) {
            page.drawLine({
              start: { x: line.x1 * pointsPerPixel, y: pageHeight - line.y1 * pointsPerPixel },
              end: { x: line.x2 * pointsPerPixel, y: pageHeight - line.y2 * pointsPerPixel },
              thickness: line.width * pointsPerPixel,
              color: pdfColorFromHex(line.color),
              dashArray: line.dashArray?.map((value) => value * pointsPerPixel),
              ...(line.lineCap === 'square' ? { lineCap: LineCapStyle.Projecting } : {}),
            })
          }

          // Fill shared endpoints on Skycut L registration marks so PDF rasterizers
          // cannot leave a hairline gap between the perpendicular stroke segments.
          const squareCapLines = pageData.lines.filter((line) => line.lineCap === 'square')
          for (let i = 0; i < squareCapLines.length; i++) {
            const line = squareCapLines[i]
            for (let j = i + 1; j < squareCapLines.length; j++) {
              const other = squareCapLines[j]
              const sharedPoint =
                (line.x1 === other.x1 && line.y1 === other.y1) ? { x: line.x1, y: line.y1 } :
                (line.x1 === other.x2 && line.y1 === other.y2) ? { x: line.x1, y: line.y1 } :
                (line.x2 === other.x1 && line.y2 === other.y1) ? { x: line.x2, y: line.y2 } :
                (line.x2 === other.x2 && line.y2 === other.y2) ? { x: line.x2, y: line.y2 } : null
              if (!sharedPoint) continue
              const size = Math.max(line.width, other.width) * pointsPerPixel
              page.drawRectangle({
                x: sharedPoint.x * pointsPerPixel - size / 2,
                y: pageHeight - sharedPoint.y * pointsPerPixel - size / 2,
                width: size,
                height: size,
                color: pdfColorFromHex(line.color),
              })
            }
          }
          for (const vector of pageData.vectors ?? []) {
            page.drawSvgPath(vector.path, {
              x: 0,
              y: pageHeight,
              scale: pointsPerPixel,
              color: vector.fill ? pdfColorFromHex(vector.fill) : undefined,
              borderColor: vector.stroke ? pdfColorFromHex(vector.stroke) : undefined,
              borderWidth: vector.stroke ? vector.strokeWidth * pointsPerPixel : undefined,
              borderDashArray: vector.dashArray?.map((value) => value * pointsPerPixel),
            })
          }
          for (const text of pageData.text ?? []) {
            const angle = text.rotationDeg * Math.PI / 180
            const centerX = text.centerX * pointsPerPixel
            const centerY = pageHeight - text.centerY * pointsPerPixel
            const x = text.x * pointsPerPixel
            const y = pageHeight - text.y * pointsPerPixel
            const dx = x - centerX
            const dy = y - centerY
            page.drawText(text.text, {
              x: centerX + dx * Math.cos(angle) + dy * Math.sin(angle),
              y: centerY - dx * Math.sin(angle) + dy * Math.cos(angle),
              size: text.fontSize * pointsPerPixel,
              color: pdfColorFromHex(text.color),
              rotate: degrees(-text.rotationDeg),
            })
          }
        }

        const pdfBytes = await pdfDoc.save()
        await fs.promises.writeFile(normalizedPath, pdfBytes)
        return { ok: true, filePath: normalizedPath }
      }

      for (const imageBytes of nodeBuffers) {
        // Check if image is PNG or JPEG by magic bytes or fallback
        const isPng = imageBytes[0] === 0x89 && imageBytes[1] === 0x50
        const image = isPng ? await pdfDoc.embedPng(imageBytes) : await pdfDoc.embedJpg(imageBytes)
        const page = pdfDoc.addPage([image.width * pointsPerPixel, image.height * pointsPerPixel])
        const scale = Math.min(page.getWidth() / image.width, page.getHeight() / image.height)
        const width = image.width * scale
        const height = image.height * scale
        page.drawImage(image, {
          x: (page.getWidth() - width) / 2,
          y: (page.getHeight() - height) / 2,
          width,
          height,
        })
      }

      const pdfBytes = await pdfDoc.save()
      await fs.promises.writeFile(normalizedPath, pdfBytes)
      return { ok: true, filePath: normalizedPath }
    }

    const dpi = Math.max(1, payload.dpi ?? 300)

    for (let i = 0; i < nodeBuffers.length; i++) {
      const p = nodeBuffers.length === 1 ? normalizedPath : normalizedPath.replace(new RegExp(`\\.${extension}$`, 'i'), `-${i + 1}.${extension}`)
      const buffer = format === 'png' ? injectPngDpi(nodeBuffers[i], dpi) : format === 'jpeg' ? injectJpegDpi(nodeBuffers[i], dpi) : nodeBuffers[i]
      await fs.promises.writeFile(p, buffer)
    }

    return { ok: true, filePath: normalizedPath }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : 'Unable to export the file.' }
  }
})

function runCommand(executable: string, args: string[], env?: NodeJS.ProcessEnv): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(executable, args, { env, windowsHide: true, timeout: 15000 }, (error, stdout) => {
      if (error) {
        reject(error)
        return
      }
      resolve(stdout)
    })
  })
}

const commonPaperSizes: Record<string, { name: string; width: number; height: number }> = {
  a0: { name: 'A0', width: 841, height: 1189 },
  a1: { name: 'A1', width: 594, height: 841 },
  a2: { name: 'A2', width: 420, height: 594 },
  a3: { name: 'A3', width: 297, height: 420 },
  a4: { name: 'A4', width: 210, height: 297 },
  a5: { name: 'A5', width: 148, height: 210 },
  a6: { name: 'A6', width: 105, height: 148 },
  isoa0: { name: 'A0', width: 841, height: 1189 },
  isoa1: { name: 'A1', width: 594, height: 841 },
  isoa2: { name: 'A2', width: 420, height: 594 },
  isoa3: { name: 'A3', width: 297, height: 420 },
  isoa4: { name: 'A4', width: 210, height: 297 },
  isoa5: { name: 'A5', width: 148, height: 210 },
  isoa6: { name: 'A6', width: 105, height: 148 },
  isob4: { name: 'B4', width: 250, height: 353 },
  isob5: { name: 'B5', width: 176, height: 250 },
  northamericaletter: { name: 'Letter', width: 215.9, height: 279.4 },
  northamericanlegal: { name: 'Legal', width: 215.9, height: 355.6 },
  northamericanledger: { name: 'Ledger', width: 431.8, height: 279.4 },
  northamericanexecutive: { name: 'Executive', width: 184.15, height: 266.7 },
  letter: { name: 'Letter', width: 215.9, height: 279.4 },
  na_letter: { name: 'Letter', width: 215.9, height: 279.4 },
  legal: { name: 'Legal', width: 215.9, height: 355.6 },
  na_legal: { name: 'Legal', width: 215.9, height: 355.6 },
  tabloid: { name: 'Tabloid', width: 279.4, height: 431.8 },
  ledger: { name: 'Ledger', width: 431.8, height: 279.4 },
  executive: { name: 'Executive', width: 184.15, height: 266.7 },
  '13x19': { name: '13 × 19 in', width: 330.2, height: 482.6 },
  '13x9.5': { name: '13 × 9.5 in', width: 330.2, height: 241.3 },
}

function paperSizeFromName(rawName: string): PrinterPaperSize | null {
  const name = rawName.replace(/^\*/, '').trim()
  const normalized = name.toLowerCase().replace(/[\s-]+/g, '_')
  const known = commonPaperSizes[normalized]
  if (known) return known

  const photoSizes: Record<string, PrinterPaperSize> = {
    '4x6': { name, width: 101.6, height: 152.4 },
    '5x7': { name, width: 127, height: 177.8 },
    '8x10': { name, width: 203.2, height: 254 },
    '8.5x11': { name, width: 215.9, height: 279.4 },
    '11x17': { name, width: 279.4, height: 431.8 },
  }
  const photoMatch = name.toLowerCase().match(/^(4x6|5x7|8x10|8\.5x11|11x17)(?:[._-].*)?$/)
  if (photoMatch) return photoSizes[photoMatch[1]]

  const dimensions = name.match(/(\d+(?:\.\d+)?)\s*x\s*(\d+(?:\.\d+)?)(mm|cm|in)?/i)
  if (!dimensions) return null
  const unit = dimensions[3]?.toLowerCase() ?? 'mm'
  const multiplier = unit === 'in' ? 25.4 : unit === 'cm' ? 10 : 1
  const width = Number(dimensions[1]) * multiplier
  const height = Number(dimensions[2]) * multiplier
  return {
    name,
    width: Math.round(width * 100) / 100,
    height: Math.round(height * 100) / 100,
  }
}

function paperSizeFromDimensions(width: number, height: number): PrinterPaperSize | null {
  for (const paper of Object.values(commonPaperSizes)) {
    const direct = Math.abs(paper.width - width) < 1 && Math.abs(paper.height - height) < 1
    const rotated = Math.abs(paper.height - width) < 1 && Math.abs(paper.width - height) < 1
    if (direct || rotated) return paper
  }
  return null
}

function formatDriverPaperSizeName(rawName: string, width: number, height: number): string {
  const name = rawName.trim()
  if (!name || /^(?:unknown|custom)$/i.test(name)) {
    return `${width} × ${height} mm`
  }

  const isJis = /^JIS(?=[A-Z]\d)/i.test(name)
  const formatted = name
    .replace(/^NorthAmerica/i, '')
    .replace(/^(?:ISO|JIS)(?=[A-Z]\d)/i, '')
  return isJis ? `${formatted} (JIS)` : formatted
}

function isDriverPaperSize(entry: unknown): entry is PrinterPaperSize {
  if (!entry || typeof entry !== 'object') return false
  const candidate = entry as Record<string, unknown>
  return typeof candidate.name === 'string'
    && typeof candidate.width === 'number'
    && Number.isFinite(candidate.width)
    && candidate.width > 0
    && typeof candidate.height === 'number'
    && Number.isFinite(candidate.height)
    && candidate.height > 0
}

async function getDriverPaperSizes(printerName: string, printerOptions: object): Promise<PrinterPaperSize[]> {
  let candidates: string[] = []

  if (process.platform === 'win32') {
    const script = [
      '$ErrorActionPreference = "Stop"',
      'Add-Type -AssemblyName System.Printing',
      '$server = New-Object System.Printing.LocalPrintServer',
      '$queue = $server.GetPrintQueue($env:POLAROID_PRINTER_NAME)',
      '$caps = $queue.GetPrintCapabilities()',
      '$sizes = @($caps.PageMediaSizeCapability | Where-Object { $_.Width -and $_.Height } | ForEach-Object {',
      '  @{ name = if ($_.PageMediaSizeName) { [string]$_.PageMediaSizeName } else { "Custom" }; width = [Math]::Round($_.Width * 25.4 / 96, 2); height = [Math]::Round($_.Height * 25.4 / 96, 2) }',
      '})',
      'ConvertTo-Json -InputObject $sizes -Compress',
    ].join('; ')
    const output = await runCommand('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      ...process.env,
      POLAROID_PRINTER_NAME: printerName,
    })
    const parsed: unknown = JSON.parse(output.trim())
    const entries = Array.isArray(parsed) ? parsed : [parsed]
    const sizes = new Map<string, PrinterPaperSize>()
    entries
      .filter(isDriverPaperSize)
      .forEach((entry) => {
        const known = paperSizeFromName(entry.name) ?? paperSizeFromDimensions(entry.width, entry.height)
        const driverName = entry.name.trim()
        const name = driverName && !/^(?:unknown|custom)$/i.test(driverName)
          ? driverName
          : known?.name ?? formatDriverPaperSizeName(driverName, entry.width, entry.height)
        const size = {
          name,
          width: Math.min(entry.width, entry.height),
          height: Math.max(entry.width, entry.height),
        }
        sizes.set(`${size.name}:${size.width}x${size.height}`, size)
      })
    return [...sizes.values()].sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }))
  }

  if (process.platform === 'darwin' || process.platform === 'linux') {
    const output = await runCommand('lpoptions', ['-p', printerName, '-l'])
    const mediaLine = output.split(/\r?\n/).find((line) => /^(?:PageSize|Page Size|media|Media)\//i.test(line))
    if (mediaLine) {
      candidates = mediaLine.slice(mediaLine.indexOf(':') + 1).trim().split(/\s+/).filter(Boolean)
    }
  }

  if (candidates.length === 0) {
    for (const [key, value] of Object.entries(printerOptions)) {
      if (/^(?:media-supported|PageSize|Page Size|paper-sizes)$/i.test(key) && typeof value === 'string') {
        candidates.push(...value.split(/[,\s]+/).filter(Boolean))
      }
    }
  }

  const sizes = new Map<string, PrinterPaperSize>()
  for (const candidate of candidates) {
    const paper = paperSizeFromName(candidate)
    if (paper) {
      const size = { ...paper, name: candidate, width: Math.min(paper.width, paper.height), height: Math.max(paper.width, paper.height) }
      sizes.set(`${size.name}:${size.width}x${size.height}`, size)
    }
  }
  return [...sizes.values()].sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }))
}

async function getPrinterConfiguration(
  printerName: string,
  showDialog = false,
  ownerWindowHandle?: Buffer,
  preferenceInput?: PrinterPreferenceInput,
): Promise<PrinterConfiguration> {
  if (process.platform !== 'win32') return {}

  const script = String.raw`$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;

public sealed class PolaroidPrinterConfig
{
    public string paperSize { get; set; }
    public double? paperWidth { get; set; }
    public double? paperHeight { get; set; }
    public string orientation { get; set; }
    public bool? color { get; set; }
    public string duplexMode { get; set; }
}

public static class PolaroidPrinterNative
{
    private const int DM_OUT_BUFFER = 2;
    private const int DM_IN_PROMPT = 4;
    private const int DM_IN_BUFFER = 8;
    private const int DM_ORIENTATION = 0x00000001;
    private const int DM_PAPERSIZE = 0x00000002;
    private const int DM_PAPERWIDTH = 0x00000008;
    private const int DM_PAPERLENGTH = 0x00000004;
    private const int DM_FORMNAME = 0x00010000;
    private const int DM_COLOR = 0x00000800;
    private const int DM_DUPLEX = 0x00001000;

    [DllImport("winspool.drv", EntryPoint = "OpenPrinterW", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool OpenPrinter(string name, out IntPtr printer, IntPtr defaults);

    [DllImport("winspool.drv", EntryPoint = "ClosePrinter", SetLastError = true)]
    private static extern bool ClosePrinter(IntPtr printer);

    [DllImport("winspool.drv", EntryPoint = "DocumentPropertiesW", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern int DocumentProperties(IntPtr owner, IntPtr printer, string name, IntPtr output, IntPtr input, int mode);

    [DllImport("user32.dll")]
    private static extern IntPtr GetForegroundWindow();

    private static short PaperId(string name)
    {
        string normalized = "";
        foreach (char character in name)
            if (Char.IsLetterOrDigit(character)) normalized += Char.ToUpperInvariant(character);
        switch (normalized)
        {
            case "A3": case "ISOA3": return 8;
            case "A4": case "ISOA4": return 9;
            case "A5": case "ISOA5": return 11;
            case "B4": case "ISOB4": return 12;
            case "B5": case "ISOB5": return 13;
            case "LETTER": case "NORTHAMERICALETTER": return 1;
            case "LEGAL": case "NORTHAMERICALEGAL": return 5;
            case "TABLOID": case "LEDGER": case "11X17": case "NORTHAMERICALEDGER": return 17;
            default: return 256;
        }
    }

    private static void ApplyPreferenceInput(IntPtr devMode, string paperName, double width, double height, string orientation)
    {
        if (width <= 0 || height <= 0) return;

        short paperId = PaperId(paperName ?? "");
        short paperWidth = (short)Math.Round(Math.Min(width, height) * 10);
        short paperHeight = (short)Math.Round(Math.Max(width, height) * 10);
        Marshal.WriteInt16(devMode, 78, paperId);
        Marshal.WriteInt16(devMode, 80, paperHeight);
        Marshal.WriteInt16(devMode, 82, paperWidth);

        int fields = Marshal.ReadInt32(devMode, 72) | DM_PAPERSIZE | DM_PAPERWIDTH | DM_PAPERLENGTH;
        if (paperId == 256 && !String.IsNullOrWhiteSpace(paperName))
        {
            for (int index = 0; index < 32; index++)
                Marshal.WriteInt16(devMode, 102 + index * 2, 0);
            for (int index = 0; index < paperName.Length && index < 31; index++)
                Marshal.WriteInt16(devMode, 102 + index * 2, paperName[index]);
            fields |= DM_FORMNAME;
        }
        else
        {
            fields &= ~DM_FORMNAME;
        }
        if (orientation == "portrait" || orientation == "landscape")
        {
            Marshal.WriteInt16(devMode, 76, (short)(orientation == "landscape" ? 2 : 1));
            fields |= DM_ORIENTATION;
        }
        Marshal.WriteInt32(devMode, 72, fields);
    }

    private static string PaperName(short paperId)
    {
        switch (paperId)
        {
            case 1: return "Letter";
            case 5: return "Legal";
            case 8: return "A3";
            case 9: return "A4";
            case 11: return "A5";
            case 12: return "B4";
            case 13: return "B5";
            case 14: return "Folio";
            case 17: return "11x17";
            case 43: return "A4";
            case 70: return "A6";
            default: return null;
        }
    }

    public static PolaroidPrinterConfig Configure(
        string name,
        bool showDialog,
        string ownerHandle,
        string preferredPaperName,
        double preferredPaperWidth,
        double preferredPaperHeight,
        string preferredOrientation)
    {
        IntPtr printer = IntPtr.Zero;
        IntPtr devMode = IntPtr.Zero;
        try
        {
            if (!OpenPrinter(name, out printer, IntPtr.Zero))
                throw new Win32Exception(Marshal.GetLastWin32Error(), "Unable to open the selected printer.");

            int size = DocumentProperties(IntPtr.Zero, printer, name, IntPtr.Zero, IntPtr.Zero, 0);
            if (size <= 0)
                throw new Win32Exception("The printer driver did not provide a valid DEVMODE size.");

            devMode = Marshal.AllocHGlobal(size);
            IntPtr owner = showDialog && !String.IsNullOrEmpty(ownerHandle)
                ? new IntPtr(unchecked((long)UInt64.Parse(ownerHandle)))
                : (showDialog ? GetForegroundWindow() : IntPtr.Zero);
            int result = DocumentProperties(IntPtr.Zero, printer, name, devMode, IntPtr.Zero, DM_OUT_BUFFER);

            if (showDialog && result == 2)
                throw new OperationCanceledException("Printer preferences were cancelled.");
            if (result != 1)
                throw new Win32Exception(Marshal.GetLastWin32Error(), "The printer driver could not return its settings.");

            if (showDialog)
            {
                ApplyPreferenceInput(devMode, preferredPaperName, preferredPaperWidth, preferredPaperHeight, preferredOrientation);
                result = DocumentProperties(owner, printer, name, devMode, devMode, DM_IN_BUFFER | DM_OUT_BUFFER | DM_IN_PROMPT);
                if (result == 2)
                    throw new OperationCanceledException("Printer preferences were cancelled.");
                if (result != 1)
                    throw new Win32Exception(Marshal.GetLastWin32Error(), "The printer driver could not return its settings.");
            }

            int fields = Marshal.ReadInt32(devMode, 72);
            short paperId = Marshal.ReadInt16(devMode, 78);
            short orientationValue = Marshal.ReadInt16(devMode, 76);
            short paperLength = Marshal.ReadInt16(devMode, 80);
            short paperWidth = Marshal.ReadInt16(devMode, 82);
            short colorValue = Marshal.ReadInt16(devMode, 92);
            short duplexValue = Marshal.ReadInt16(devMode, 94);
            string formName = (fields & DM_FORMNAME) != 0
                ? (Marshal.PtrToStringUni(IntPtr.Add(devMode, 102), 32) ?? "").TrimEnd('\0', ' ')
                : "";

            return new PolaroidPrinterConfig
            {
                paperSize = !String.IsNullOrWhiteSpace(formName) ? formName : PaperName(paperId),
                paperWidth = (fields & DM_PAPERWIDTH) != 0 && paperWidth > 0 ? (double?)(paperWidth / 10.0) : null,
                paperHeight = (fields & DM_PAPERLENGTH) != 0 && paperLength > 0 ? (double?)(paperLength / 10.0) : null,
                orientation = (fields & DM_ORIENTATION) != 0 ? (orientationValue == 2 ? "landscape" : "portrait") : null,
                color = (fields & DM_COLOR) != 0 ? (bool?)(colorValue == 2) : null,
                duplexMode = (fields & DM_DUPLEX) == 0 ? null :
                    (duplexValue == 1 ? "simplex" : duplexValue == 2 ? "longEdge" : duplexValue == 3 ? "shortEdge" : null)
            };
        }
        finally
        {
            if (devMode != IntPtr.Zero) Marshal.FreeHGlobal(devMode);
            if (printer != IntPtr.Zero) ClosePrinter(printer);
        }
    }
}
'@
[PolaroidPrinterNative]::Configure(
  $env:POLAROID_PRINTER_NAME,
  [bool]::Parse($env:POLAROID_SHOW_DIALOG),
  $env:POLAROID_OWNER_HWND,
  $env:POLAROID_PAPER_NAME,
  [double]::Parse($env:POLAROID_PAPER_WIDTH_MM, [System.Globalization.CultureInfo]::InvariantCulture),
  [double]::Parse($env:POLAROID_PAPER_HEIGHT_MM, [System.Globalization.CultureInfo]::InvariantCulture),
  $env:POLAROID_ORIENTATION
) | ConvertTo-Json -Compress`

  const output = await new Promise<string>((resolve, reject) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], {
      env: {
        ...process.env,
        POLAROID_PRINTER_NAME: printerName,
        POLAROID_SHOW_DIALOG: String(showDialog),
        POLAROID_PAPER_NAME: preferenceInput?.name ?? '',
        POLAROID_PAPER_WIDTH_MM: String(preferenceInput?.width ?? 0),
        POLAROID_PAPER_HEIGHT_MM: String(preferenceInput?.height ?? 0),
        POLAROID_ORIENTATION: preferenceInput?.orientation ?? '',
        POLAROID_OWNER_HWND: ownerWindowHandle
          ? (ownerWindowHandle.length >= 8 ? ownerWindowHandle.readBigUInt64LE(0).toString() : ownerWindowHandle.readUInt32LE(0).toString())
          : '',
      },
      windowsHide: true,
      timeout: 0,
      maxBuffer: 1024 * 1024,
    }, (error, stdout) => {
      if (error) {
        reject(error)
        return
      }
      resolve(stdout)
    })
  })

  return JSON.parse(output.trim()) as PrinterConfiguration
}

function getPrintPreferencesPath() {
  return path.join(app.getPath('userData'), 'print-preferences.json')
}

function loadLastSelectedPrinter(): string | null {
  try {
    const preferences = JSON.parse(fs.readFileSync(getPrintPreferencesPath(), 'utf8'))
    return typeof preferences.lastSelectedPrinter === 'string' && preferences.lastSelectedPrinter.trim()
      ? preferences.lastSelectedPrinter
      : null
  } catch {
    return null
  }
}

function saveLastSelectedPrinter(printerName: string) {
  fs.writeFileSync(getPrintPreferencesPath(), JSON.stringify({ lastSelectedPrinter: printerName }, null, 2), 'utf8')
}

ipcMain.handle('get-last-selected-printer', (event) => {
  const sourceWindow = BrowserWindow.fromWebContents(event.sender)
  if (!sourceWindow || sourceWindow !== printPreviewWindow || sourceWindow.isDestroyed()) return null
  return loadLastSelectedPrinter()
})

ipcMain.handle('set-last-selected-printer', (event, printerName: string) => {
  const sourceWindow = BrowserWindow.fromWebContents(event.sender)
  if (!sourceWindow || sourceWindow !== printPreviewWindow || sourceWindow.isDestroyed()) {
    return { ok: false, error: 'The print preview window is no longer available.' }
  }
  if (typeof printerName !== 'string' || !printerName.trim() || printerName.length > 512) {
    return { ok: false, error: 'The selected printer name is invalid.' }
  }
  try {
    saveLastSelectedPrinter(printerName)
    return { ok: true }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : 'Unable to save the selected printer.' }
  }
})

ipcMain.handle('list-printers', async (event) => {
  const sourceWindow = BrowserWindow.fromWebContents(event.sender)
  if (!sourceWindow || sourceWindow !== printPreviewWindow || sourceWindow.isDestroyed()) {
    return { printers: [], error: 'The print preview window is no longer available.' }
  }
  try {
    const printers = await sourceWindow.webContents.getPrintersAsync()
    return {
      printers: printers.map(({ name, displayName, isDefault }) => ({ name, displayName, isDefault })),
    }
  } catch (error) {
    return { printers: [], error: error instanceof Error ? error.message : 'Unable to list printers.' }
  }
})

ipcMain.handle('get-printer-paper-sizes', async (event, printerName: string) => {
  const sourceWindow = BrowserWindow.fromWebContents(event.sender)
  if (!sourceWindow || sourceWindow !== printPreviewWindow || sourceWindow.isDestroyed()) {
    return { paperSizes: [], error: 'The print preview window is no longer available.' }
  }
  if (typeof printerName !== 'string' || !printerName.trim()) {
    return { paperSizes: [], error: 'Select a printer first.' }
  }

  try {
    const printers = await sourceWindow.webContents.getPrintersAsync()
    const printer = printers.find((item) => item.name === printerName)
    if (!printer) return { paperSizes: [], error: 'The selected printer is no longer available.' }
    const sizes = await getDriverPaperSizes(printer.name, printer.options as Record<string, string>)
    let configuration: PrinterConfiguration = {}
    try {
      configuration = await getPrinterConfiguration(printer.name)
    } catch {
      // Keep the driver's available media list usable even if its defaults cannot be read.
    }
    return sizes.length
      ? { paperSizes: sizes, configuration }
      : { paperSizes: [], configuration, error: 'This printer driver did not report supported paper sizes.' }
  } catch (error) {
    return { paperSizes: [], error: error instanceof Error ? error.message : 'Unable to read printer paper sizes.' }
  }
})

ipcMain.handle('open-printer-preferences', async (event, printerName: string, preferenceInput?: PrinterPreferenceInput) => {
  const sourceWindow = BrowserWindow.fromWebContents(event.sender)
  if (!sourceWindow || sourceWindow !== printPreviewWindow || sourceWindow.isDestroyed()) {
    return { ok: false, error: 'The print preview window is no longer available.' }
  }
  if (typeof printerName !== 'string' || !printerName.trim()) {
    return { ok: false, error: 'Select a printer first.' }
  }
  if (preferenceInput !== undefined && (
    typeof preferenceInput.name !== 'string' ||
    !Number.isFinite(preferenceInput.width) || preferenceInput.width <= 0 || preferenceInput.width > 2000 ||
    !Number.isFinite(preferenceInput.height) || preferenceInput.height <= 0 || preferenceInput.height > 2000 ||
    !['portrait', 'landscape'].includes(preferenceInput.orientation)
  )) {
    return { ok: false, error: 'The selected paper settings are invalid.' }
  }
  if (process.platform !== 'win32') {
    return { ok: false, error: 'The printer driver preferences dialog is currently supported on Windows.' }
  }

  try {
    const printers = await sourceWindow.webContents.getPrintersAsync()
    const printer = printers.find((item) => item.name === printerName)
    if (!printer) {
      return { ok: false, error: 'The selected printer is no longer available.' }
    }

    let validatedPreferenceInput = preferenceInput
    if (preferenceInput) {
      const supportedSizes = await getDriverPaperSizes(printerName, printer.options as Record<string, string>)
      const selectedSize = supportedSizes.find((size) =>
        size.name === preferenceInput.name &&
        Math.abs(size.width - preferenceInput.width) < 0.1 &&
        Math.abs(size.height - preferenceInput.height) < 0.1,
      )
      if (!selectedSize) return { ok: false, error: 'The selected paper size is no longer supported by this printer.' }
      validatedPreferenceInput = { ...selectedSize, orientation: preferenceInput.orientation }
    }

    const configuration = await getPrinterConfiguration(printerName, true, sourceWindow.getNativeWindowHandle(), validatedPreferenceInput)
    return { ok: true, configuration }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : 'Unable to open printer driver preferences.' }
  }
})

function createPrintPreviewHtml(payload: PrintPreviewPayload): string {
  if (!payload.pages.length || !Number.isFinite(payload.dpi) || payload.dpi <= 0) {
    throw new Error('The print preview does not contain valid pages.')
  }

  const firstPage = payload.pages[0]
  if (!Number.isFinite(firstPage.width) || !Number.isFinite(firstPage.height) || firstPage.width <= 0 || firstPage.height <= 0) {
    throw new Error('The print preview page has invalid dimensions.')
  }

  const originalWidthMm = firstPage.width * 25.4 / payload.dpi
  const originalHeightMm = firstPage.height * 25.4 / payload.dpi
  const pageMarkup = payload.pages.map((page, pageIndex) => {
    if (page.width !== firstPage.width || page.height !== firstPage.height) {
      throw new Error('All pages in a print job must have the same paper size.')
    }

    const images = page.images.map((image) => {
      const buffer = Buffer.from(image.buffer)
      const mime = buffer[0] === 0x89 && buffer[1] === 0x50 ? 'image/png' : 'image/jpeg'
      const source = `data:${mime};base64,${buffer.toString('base64')}`
      const left = image.x / page.width * 100
      const top = image.y / page.height * 100
      const width = image.width / page.width * 100
      const height = image.height / page.height * 100
      const rotation = image.rotationDeg ? ` transform:rotate(${image.rotationDeg}deg);transform-origin:center center;` : ''
      return `<img alt="" src="${source}" style="left:${left}%;top:${top}%;width:${width}%;height:${height}%;${rotation}">`
    }).join('')
    const lines = page.lines.map((line) => {
      const stroke = /^#[\da-f]{6}$/i.test(line.color ?? '') ? line.color : '#000000'
      const dashArray = line.dashArray?.length ? ` stroke-dasharray="${line.dashArray.join(' ')}"` : ''
      return `<line x1="${line.x1}" y1="${line.y1}" x2="${line.x2}" y2="${line.y2}" stroke="${stroke}" stroke-width="${line.width}"${dashArray}/>`
    }).join('')
    const escapeSvg = (value: string) => value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    const vectors = (page.vectors ?? []).map((vector) => {
      const fill = vector.fill ? escapeSvg(/^#[\da-f]{6}$/i.test(vector.fill) ? vector.fill : '#000000') : 'none'
      const stroke = vector.stroke ? escapeSvg(/^#[\da-f]{6}$/i.test(vector.stroke) ? vector.stroke : '#000000') : 'none'
      const dashArray = vector.dashArray?.length ? ` stroke-dasharray="${vector.dashArray.join(' ')}"` : ''
      return `<path d="${escapeSvg(vector.path)}" fill="${fill}" stroke="${stroke}" stroke-width="${vector.strokeWidth}"${dashArray}/>`
    }).join('')
    const text = (page.text ?? []).map((item) => {
      const color = /^#[\da-f]{6}$/i.test(item.color) ? item.color : '#000000'
      const transform = item.rotationDeg ? ` transform="rotate(${item.rotationDeg} ${item.centerX} ${item.centerY})"` : ''
      return `<text x="${item.x}" y="${item.y}" font-family="Helvetica, Arial, sans-serif" font-size="${item.fontSize}" fill="${color}"${transform}>${escapeSvg(item.text)}</text>`
    }).join('')

    return `<section class="page-row"><div class="paper" data-page="${pageIndex + 1}"><div class="artwork">${images}<svg viewBox="0 0 ${page.width} ${page.height}" preserveAspectRatio="none" aria-hidden="true">${lines}${vectors}${text}</svg></div></div></section>`
  }).join('')

  return `<!doctype html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Polaroid Print Preview</title>
  <style>
    * { box-sizing: border-box; }
    html, body { margin: 0; min-height: 100%; font-family: Inter, "Segoe UI", system-ui, sans-serif; background: #202328; color: #e7e9ed; }
    button, select, input { font: inherit; }
    button { color: inherit; cursor: pointer; }
    .workspace { min-height: 100vh; display: grid; grid-template-rows: 54px minmax(0, 1fr); }
    .topbar { display: flex; align-items: center; justify-content: space-between; padding: 0 18px; background: #292c31; border-bottom: 1px solid #111318; }
    .brand { display: flex; align-items: center; gap: 10px; font-size: 14px; font-weight: 650; }
    .brand-mark { width: 23px; height: 23px; display: grid; place-items: center; border-radius: 5px; background: #df9c48; color: #20170d; }
    .top-actions { display: flex; align-items: center; gap: 8px; }
    .button { border: 1px solid #454950; border-radius: 5px; background: #35383e; padding: 7px 12px; font-size: 12px; }
    .button:hover { background: #42464d; }
    .button.primary { border-color: #df9c48; background: #df9c48; color: #20170d; font-weight: 700; padding-inline: 18px; }
    .content { min-height: 0; display: grid; grid-template-columns: minmax(0, 1fr) 310px; }
    .preview-area { min-width: 0; display: grid; grid-template-rows: 42px minmax(0, 1fr) 34px; background: #1c1e22; }
    .preview-toolbar { display: flex; align-items: center; justify-content: center; gap: 8px; border-bottom: 1px solid #111318; background: #24262b; }
    .preview-toolbar button { width: 26px; height: 25px; padding: 0; border: 1px solid #42454b; border-radius: 4px; background: #303238; }
    #zoom-value { min-width: 42px; text-align: center; font-size: 11px; color: #c4c6ca; }
    .preview-scroll { min-height: 0; overflow: auto; display: flex; justify-content: center; align-items: flex-start; padding: 28px; }
    .pages { display: flex; flex-direction: column; align-items: center; gap: 26px; }
    .print-pages { display: none; }
    .layout-preview { position: relative; overflow: visible; }
    .layout-preview .print-output-page { box-shadow: 0 5px 25px #000a; }
    .page-row { position: relative; width: max-content; }
    .paper { position: relative; overflow: hidden; background: white; box-shadow: 0 5px 25px #000a; }
    .artwork { position: absolute; left: 0; top: 0; background: #fff; transform-origin: top left; touch-action: none; cursor: grab; }
    .artwork.dragging { cursor: grabbing; }
    .artwork img, .print-artwork img { position: absolute; display: block; object-fit: fill; }
    .artwork svg, .print-artwork svg { position: absolute; inset: 0; width: 100%; height: 100%; overflow: visible; }
    .statusbar { display: flex; align-items: center; padding: 0 12px; border-top: 1px solid #34373d; color: #92959b; font-size: 10px; }
    .settings { min-height: 0; overflow: auto; background: #292c31; border-left: 1px solid #111318; }
    .settings-heading { padding: 15px 16px 12px; border-bottom: 1px solid #41444a; font-size: 13px; font-weight: 650; }
    .group { padding: 14px 16px; border-bottom: 1px solid #41444a; }
    .group-title { margin: 0 0 12px; color: #e5e6e9; font-size: 11px; font-weight: 700; letter-spacing: .45px; text-transform: uppercase; }
    .printer-name { margin-bottom: 10px; color: #b6b9bf; font-size: 11px; }
    .full-button { width: 100%; }
    .field { display: grid; grid-template-columns: 90px minmax(0, 1fr); align-items: center; gap: 8px; margin: 9px 0; color: #bfc1c6; font-size: 11px; }
    select, input[type=number], input[type=text] { width: 100%; height: 29px; padding: 0 8px; border: 1px solid #4a4d54; border-radius: 4px; background: #202227; color: #e5e6e9; }
    .orient, .mode-tabs, .radio-row { display: flex; gap: 6px; }
    .orient button, .mode-tabs button { flex: 1; border: 1px solid #4a4d54; border-radius: 4px; background: #202227; padding: 6px; font-size: 11px; }
    .orient button.active, .mode-tabs button.active { border-color: #df9c48; color: #f3b86e; }
    .radio-row { flex-wrap: wrap; margin: 8px 0; color: #bfc1c6; font-size: 11px; }
    .radio-row label { display: inline-flex; align-items: center; gap: 5px; }
    .radio-row input { accent-color: #df9c48; }
    .subgroup { margin-top: 12px; }
    .subgroup[hidden] { display: none; }
    #page-range-field[hidden], #custom-scale-field[hidden] { display: none; }
    .range-row { display: grid; grid-template-columns: 1fr 66px; align-items: center; gap: 8px; }
    input[type=range] { width: 100%; accent-color: #df9c48; }
    .check-row { display: flex; align-items: center; gap: 8px; margin-top: 10px; color: #bfc1c6; font-size: 11px; }
    .check-row input { accent-color: #df9c48; }
    .xy-fields { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
    .hint { margin: 9px 0 0; color: #858990; font-size: 10px; line-height: 1.45; }
    #status { min-height: 15px; margin-top: 9px; color: #dfb374; font-size: 10px; }
    .print-output-page { position: relative; overflow: hidden; background: #fff; break-after: page; page-break-after: always; }
    .print-output-page:last-child { break-after: auto; page-break-after: auto; }
    .print-slot { position: absolute; overflow: hidden; }
    .print-artwork { position: absolute; transform-origin: top left; background: #fff; }

    /* Unslop refinement: print workspace visual system; print media rules remain unchanged. */
    html, body { background: #141719; color: #edf1f3; }
    .workspace { background: #141719; }
    .topbar {
      background: #20262b;
      border-bottom-color: #343c42;
    }
    .brand { color: #edf1f3; font-weight: 600; }
    .brand-mark {
      border-radius: 5px;
      background: #38a8f5;
      color: #081722;
    }
    .button {
      min-height: 32px;
      border-color: #3b454c;
      border-radius: 6px;
      background: #252c31;
      color: #edf1f3;
      transition: background-color 140ms ease, border-color 140ms ease, color 140ms ease;
    }
    .button:hover:not(:disabled) {
      border-color: #4b6278;
      background: #303a41;
    }
    .button.primary {
      border-color: #38a8f5;
      background: #38a8f5;
      color: #081722;
      font-weight: 600;
    }
    .button.primary:hover:not(:disabled) {
      border-color: #57b7fa;
      background: #57b7fa;
    }
    .content { background: #141719; }
    .preview-area { background: #171c20; }
    .preview-toolbar {
      border-bottom-color: #343c42;
      background: #20262b;
    }
    .preview-toolbar button {
      width: 30px;
      height: 28px;
      border-color: #3b454c;
      border-radius: 5px;
      background: #252c31;
      color: #edf1f3;
    }
    .preview-toolbar button:hover {
      border-color: #4b6278;
      background: #303a41;
    }
    #zoom-value { color: #a5afb6; font-variant-numeric: tabular-nums; }
    .preview-scroll {
      background: #171c20;
      scrollbar-color: #46515a #171c20;
    }
    .paper { box-shadow: 0 14px 36px rgba(0, 0, 0, .42); }
    .statusbar {
      border-top-color: #343c42;
      background: #20262b;
      color: #a5afb6;
    }
    .settings {
      background: #191e22;
      border-left-color: #343c42;
      scrollbar-color: #46515a #191e22;
    }
    .settings-heading {
      padding: 16px;
      border-bottom-color: #343c42;
      color: #edf1f3;
      font-size: 13px;
      font-weight: 600;
    }
    .group { border-bottom-color: #343c42; }
    .group-title {
      color: #89959d;
      font-size: 10px;
      font-weight: 600;
      letter-spacing: .55px;
    }
    .printer-name,
    .field,
    .radio-row,
    .check-row { color: #a5afb6; }
    select, input[type=number], input[type=text] {
      border-color: #3b454c;
      border-radius: 6px;
      background: #171c20;
      color: #edf1f3;
    }
    select:focus-visible,
    input:focus-visible,
    button:focus-visible {
      outline: 2px solid #38a8f5;
      outline-offset: 2px;
    }
    .orient button, .mode-tabs button {
      border-color: #3b454c;
      border-radius: 6px;
      background: #20262b;
      color: #cbd3d8;
    }
    .orient button.active, .mode-tabs button.active {
      border-color: #38a8f5;
      background: #263b46;
      color: #edf1f3;
    }
    .radio-row input, .check-row input, input[type=range] {
      accent-color: #38a8f5;
    }
    .hint { color: #89959d; }
    #status { color: #f0bd68; }
    .button:disabled,
    select:disabled,
    input:disabled { cursor: not-allowed; opacity: .48; }
    @media (max-width: 980px) {
      .content { grid-template-columns: minmax(0, 1fr) 290px; }
      .group { padding: 12px; }
      .field { grid-template-columns: 78px minmax(0, 1fr); }
    }
    @media (max-width: 720px) {
      .content { grid-template-columns: minmax(0, 1fr); grid-template-rows: minmax(240px, 1fr) minmax(260px, 42vh); }
      .settings { border-left: 0; border-top: 1px solid #343c42; }
      .preview-scroll { padding: 18px; }
    }

    @media print {
      html, body, .workspace, .content, .preview-area { display: block; width: auto; min-height: 0; margin: 0; background: #fff; overflow: visible; }
      .topbar, .preview-toolbar, .settings, .statusbar { display: none !important; }
      .preview-scroll { display: block; overflow: visible; padding: 0; }
      .pages { display: none !important; }
      .print-pages { display: block !important; }
      .print-output-page { width: var(--paper-width) !important; height: var(--paper-height) !important; transform: none !important; }
      #layout-preview { display: none !important; }
    }
  </style>
  <style id="print-page-style"></style>
</head>
<body>
  <div class="workspace">
    <header class="topbar">
      <div class="brand"><span class="brand-mark">P</span><span>Print Preview</span></div>
      <div class="top-actions">
        <button class="button" type="button" onclick="window.polaroidEngine.closePrintPreview()">Cancel</button>
        <button id="print-button" class="button primary" type="button" onclick="printSheet()">Print</button>
      </div>
    </header>
    <div class="content">
      <main class="preview-area">
        <div class="preview-toolbar">
          <button type="button" title="Previous page" onclick="showPage(currentPage - 1)">‹</button>
          <span id="page-label">Page 1 of ${payload.pages.length}</span>
          <button type="button" title="Next page" onclick="showPage(currentPage + 1)">›</button>
          <span style="width:8px"></span>
          <button type="button" title="Zoom out" onclick="setZoom(zoom - 10)">−</button>
          <span id="zoom-value">Fit</span>
          <button type="button" title="Zoom in" onclick="setZoom(zoom + 10)">+</button>
          <button type="button" title="Fit page" onclick="fitPreview()">Fit</button>
        </div>
        <div class="preview-scroll" id="preview-scroll"><div class="pages">${pageMarkup}</div><div class="layout-preview" id="layout-preview" hidden></div><div class="print-pages" id="print-pages"></div></div>
        <div class="statusbar">${payload.pages.length} page(s) · Artwork prepared at ${payload.dpi} DPI</div>
      </main>
      <aside class="settings">
        <div class="settings-heading">Print Settings</div>
        <section class="group">
          <h2 class="group-title">Printer</h2>
          <label class="field"><span>Printer</span><select id="printer-select" onchange="changePrinter(selectedPaperSize, false, null, true)">
            <option value="">Loading printers…</option>
          </select></label>
          <button id="printer-preferences" class="button" type="button" onclick="openPrinterPreferences()" disabled>Printer Preferences…</button>
          <label class="field"><span>Copies</span><input id="copies" type="number" min="1" max="999" step="1" value="1"></label>
          <label class="check-row"><input id="collate" type="checkbox" checked> Collate copies</label>
          <label class="check-row"><input id="grayscale" type="checkbox"> Print in grayscale (black and white)</label>
          <p class="hint">Paper sizes and names come from the printer driver. Changes sync between this preview and Printer Preferences for this print job; Windows printer defaults are not changed.</p>
        </section>
        <section class="group">
          <h2 class="group-title">Media</h2>
          <label class="field"><span>Paper size</span><select id="paper-size" onchange="changePaper()" disabled>
            <option value="">Select a printer first</option>
          </select></label>
          <div class="field"><span>Orientation</span><div class="orient">
            <button type="button" id="auto-orientation" class="active" onclick="setOrientation('auto')">Auto</button>
            <button type="button" id="portrait" onclick="setOrientation('portrait')">Portrait</button>
            <button type="button" id="landscape" onclick="setOrientation('landscape')">Landscape</button>
          </div></div>
          <label class="check-row"><input id="duplex-enabled" type="checkbox" onchange="toggleDuplex()" ${payload.duplexMode && payload.duplexMode !== 'simplex' ? 'checked' : ''}> Print on both sides of paper</label>
          <div class="radio-row" id="duplex-options" ${payload.duplexMode && payload.duplexMode !== 'simplex' ? '' : 'hidden'}>
            <label><input type="radio" name="duplex" value="longEdge" ${payload.duplexMode !== 'shortEdge' ? 'checked' : ''}> Flip on long edge</label>
            <label><input type="radio" name="duplex" value="shortEdge" ${payload.duplexMode === 'shortEdge' ? 'checked' : ''}> Flip on short edge</label>
          </div>
          <p class="hint">Available sizes come from the driver. This selection applies only to this app's current print job.</p>
        </section>
        <section class="group">
          <h2 class="group-title">Pages to Print</h2>
          <div class="radio-row">
            <label><input type="radio" name="page-selection" value="all" checked onchange="updateSelectionControls()"> All</label>
            <label><input type="radio" name="page-selection" value="current" onchange="updateSelectionControls()"> Current</label>
            <label><input type="radio" name="page-selection" value="range" onchange="updateSelectionControls()"> Pages</label>
          </div>
          <label class="field" id="page-range-field" hidden><span>Page range</span><input id="page-range" type="text" placeholder="1-3, 5" aria-label="Page range" oninput="updatePreview()"></label>
          <p class="hint">This document has ${payload.pages.length} page(s). Use commas and ranges, e.g. 1-3, 5.</p>
        </section>
        <section class="group">
          <h2 class="group-title">Page Sizing &amp; Handling</h2>
          <div class="mode-tabs">
            <button type="button" class="active" data-mode="size" onclick="setLayoutMode('size')">Size</button>
            <button type="button" data-mode="multiple" onclick="setLayoutMode('multiple')">Multiple</button>
          </div>
          <div id="size-options" class="subgroup">
            <div class="radio-row">
              <label><input type="radio" name="size-mode" value="fit" onchange="updateSizeMode()"> Fit</label>
              <label><input type="radio" name="size-mode" value="actual" checked onchange="updateSizeMode()"> Actual size</label>
              <label><input type="radio" name="size-mode" value="shrink" onchange="updateSizeMode()"> Shrink oversized pages</label>
              <label><input type="radio" name="size-mode" value="custom" onchange="updateSizeMode()"> Custom scale</label>
            </div>
            <label class="field" id="custom-scale-field" hidden><span>Scale (%)</span><div class="range-row">
              <input id="scale-range" type="range" min="10" max="200" value="100" oninput="setScale(this.value)">
              <input id="scale-number" type="number" min="10" max="200" value="100" oninput="setScale(this.value)">
            </div></label>
            <label class="check-row"><input id="center-image" type="checkbox" checked onchange="toggleCenter()"> Center Image</label>
            <div class="xy-fields">
              <label class="field"><span>Left (mm)</span><input id="position-x" type="number" step="0.1" value="0" oninput="setPosition()"></label>
              <label class="field"><span>Top (mm)</span><input id="position-y" type="number" step="0.1" value="0" oninput="setPosition()"></label>
            </div>
            <p class="hint">Paper size and orientation are sent with this job only. Other device-specific settings use the printer's existing defaults.</p>
          </div>
          <div id="multiple-options" class="subgroup" hidden>
            <label class="field"><span>Pages per sheet</span><select id="pages-per-sheet" onchange="updatePreview()">
              <option value="2">2</option><option value="4" selected>4</option><option value="6">6</option><option value="9">9</option><option value="16">16</option>
            </select></label>
            <label class="field"><span>Page order</span><select id="page-order" onchange="updatePreview()">
              <option value="horizontal">Horizontal</option><option value="vertical">Vertical</option>
              <option value="horizontal-reverse">Horizontal, reversed</option><option value="vertical-reverse">Vertical, reversed</option>
            </select></label>
          </div>
          <div id="status" role="status"></div>
        </section>
      </aside>
    </div>
  </div>
  <script>
    const originalWidthMm = ${originalWidthMm}
    const originalHeightMm = ${originalHeightMm}
    const mmToPx = 96 / 25.4
    const pageRows = Array.from(document.querySelectorAll('.page-row'))
    const papers = Array.from(document.querySelectorAll('.paper'))
    const artworks = Array.from(document.querySelectorAll('.artwork'))
    const printPages = document.getElementById('print-pages')
    const layoutPreview = document.getElementById('layout-preview')
    let outputContainer = printPages
    let availablePaperSizes = []
    let selectedPaperSize = null
    let selectedPrinterName = ''
    let printerRequestId = 0
    let isPrinting = false
    let layoutPreviewPage = 0
    let layoutPreviewPageCount = 1
    let paperWidth = originalWidthMm
    let paperHeight = originalHeightMm
    let scale = 100
    let sizeMode = 'actual'
    let layoutMode = 'size'
    let orientationMode = 'auto'
    let zoom = 0
    let fitMode = true
    let currentPage = 0
    let center = true
    let positionX = 0
    let positionY = 0
    let drag = null

    function sizeScale() {
      const fitScale = Math.min(paperWidth / originalWidthMm, paperHeight / originalHeightMm) * 100
      if (sizeMode === 'fit') return fitScale
      if (sizeMode === 'shrink') return Math.min(100, fitScale)
      if (sizeMode === 'actual') return 100
      return scale
    }

    function applyOrientation() {
      if (!selectedPaperSize) return
      paperWidth = selectedPaperSize.width
      paperHeight = selectedPaperSize.height
      const wantLandscape = orientationMode === 'landscape' ||
        (orientationMode === 'auto' && originalWidthMm > originalHeightMm)
      if ((paperWidth > paperHeight) !== wantLandscape) [paperWidth, paperHeight] = [paperHeight, paperWidth]
    }

    function updatePreview() {
      const previewScale = sizeScale()
      const left = center ? (paperWidth - originalWidthMm * previewScale / 100) / 2 : positionX
      const top = center ? (paperHeight - originalHeightMm * previewScale / 100) / 2 : positionY
      if (center) {
        positionX = left
        positionY = top
      }
      const displayedWidth = paperWidth * mmToPx * Math.max(0.1, zoom / 100)
      const displayedHeight = paperHeight * mmToPx * Math.max(0.1, zoom / 100)
      papers.forEach((paper, index) => {
        paper.style.width = displayedWidth + 'px'
        paper.style.height = displayedHeight + 'px'
        paper.style.setProperty('--paper-width', paperWidth + 'mm')
        paper.style.setProperty('--paper-height', paperHeight + 'mm')
        const artwork = artworks[index]
        artwork.style.width = originalWidthMm * mmToPx * zoom / 100 + 'px'
        artwork.style.height = originalHeightMm * mmToPx * zoom / 100 + 'px'
        artwork.style.left = left * mmToPx * zoom / 100 + 'px'
        artwork.style.top = top * mmToPx * zoom / 100 + 'px'
        artwork.style.transform = 'scale(' + previewScale / 100 + ')'
      })
      pageRows.forEach((row) => {
        row.style.width = displayedWidth + 'px'
        row.style.height = displayedHeight + 'px'
        row.style.display = pageRows.indexOf(row) === currentPage ? '' : 'none'
      })
      document.getElementById('position-x').value = left.toFixed(1)
      document.getElementById('position-y').value = top.toFixed(1)
      document.getElementById('position-x').disabled = center || layoutMode !== 'size'
      document.getElementById('position-y').disabled = center || layoutMode !== 'size'
      document.getElementById('center-image').disabled = layoutMode !== 'size'
      document.getElementById('auto-orientation').classList.toggle('active', orientationMode === 'auto')
      document.getElementById('auto-orientation').disabled = false
      document.getElementById('portrait').disabled = false
      document.getElementById('portrait').classList.toggle('active', paperHeight >= paperWidth)
      document.getElementById('landscape').classList.toggle('active', paperWidth > paperHeight)
      document.getElementById('zoom-value').textContent = zoom ? Math.round(zoom) + '%' : 'Fit'
      document.getElementById('page-label').textContent = layoutMode === 'multiple'
        ? 'Sheet ' + (layoutPreviewPage + 1) + ' of ' + layoutPreviewPageCount
        : 'Page ' + (currentPage + 1) + ' of ' + pageRows.length
      document.getElementById('print-page-style').textContent =
        '@page { size: ' + paperWidth + 'mm ' + paperHeight + 'mm; margin: 0; }'
      refreshLayoutPreview()
    }

    function fitPreview() {
      const scroll = document.getElementById('preview-scroll')
      const availableWidth = Math.max(100, scroll.clientWidth - 56)
      const availableHeight = Math.max(100, scroll.clientHeight - 56)
      zoom = Math.min(100, availableWidth / (paperWidth * mmToPx) * 100, availableHeight / (paperHeight * mmToPx) * 100)
      fitMode = true
      updatePreview()
      document.getElementById('zoom-value').textContent = 'Fit'
    }

    function setZoom(value) {
      zoom = Math.max(10, Math.min(200, Number(value)))
      fitMode = false
      updatePreview()
    }

    function showPage(index) {
      const selection = document.querySelector('input[name="page-selection"]:checked').value
      if (layoutMode === 'multiple' && selection !== 'current') {
        layoutPreviewPage = Math.max(0, Math.min(layoutPreviewPageCount - 1, index))
      } else {
        currentPage = Math.max(0, Math.min(pageRows.length - 1, index))
      }
      updatePreview()
      if (fitMode) fitPreview()
    }

    function changePaper() {
      selectedPaperSize = availablePaperSizes[Number(document.getElementById('paper-size').value)]
      if (!selectedPaperSize) return
      applyOrientation()
      positionX = 0
      positionY = 0
      updatePreview()
      if (fitMode) fitPreview()
    }

    async function changePrinter(preferredPaperSize = selectedPaperSize, keepPreferencesDisabled = false, knownConfiguration = null, persistSelection = false) {
      const printerSelect = document.getElementById('printer-select')
      const paperSelect = document.getElementById('paper-size')
      const preferencesButton = document.getElementById('printer-preferences')
      const requestedPrinterName = printerSelect.value
      const requestId = ++printerRequestId
      const previousPaperSize = preferredPaperSize
      preferencesButton.disabled = true
      selectedPrinterName = requestedPrinterName
      document.getElementById('status').textContent = ''
      if (persistSelection && requestedPrinterName) {
        const saved = await window.polaroidEngine.setLastSelectedPrinter(requestedPrinterName)
        if (!saved.ok) document.getElementById('status').textContent = saved.error || 'Unable to save the selected printer.'
      }
      selectedPaperSize = null
      availablePaperSizes = []
      paperSelect.innerHTML = '<option value="">Loading driver paper sizes…</option>'
      paperSelect.disabled = true
      document.getElementById('status').textContent = ''
      if (!requestedPrinterName) {
        paperSelect.innerHTML = '<option value="">Select a printer first</option>'
        updatePreview()
        return
      }

      try {
        const result = await window.polaroidEngine.getPrinterPaperSizes(requestedPrinterName)
        if (requestId !== printerRequestId || printerSelect.value !== requestedPrinterName) return
        const configuration = knownConfiguration || result.configuration || {}
        applyPrinterConfiguration(configuration)
        if (result.error || !result.paperSizes.length) {
          paperSelect.innerHTML = '<option value="">No driver paper sizes available</option>'
          document.getElementById('status').textContent = result.error || 'The driver reported no paper sizes.'
          preferencesButton.disabled = keepPreferencesDisabled
          updatePreview()
          return
        }
        const hasDriverPaperDefault = Boolean(configuration.paperSize) ||
          (Number.isFinite(configuration.paperWidth) && Number.isFinite(configuration.paperHeight))
        const preferred = previousPaperSize || (hasDriverPaperDefault ? {
          name: configuration.paperSize || '',
          width: configuration.paperWidth,
          height: configuration.paperHeight,
        } : null)
        populatePaperSizes(result.paperSizes, preferred)
        preferencesButton.disabled = keepPreferencesDisabled
      } catch (error) {
        if (requestId !== printerRequestId || printerSelect.value !== requestedPrinterName) return
        paperSelect.innerHTML = '<option value="">Unable to load paper sizes</option>'
        document.getElementById('status').textContent = error instanceof Error ? error.message : 'Unable to read printer paper sizes.'
        preferencesButton.disabled = keepPreferencesDisabled
        updatePreview()
      }
    }

    function canonicalPaperName(value) {
      const normalized = String(value || '').toLowerCase().replace(/[^a-z0-9]/g, '')
      const aliases = {
        isoa0: 'a0', isoa1: 'a1', isoa2: 'a2', isoa3: 'a3', isoa4: 'a4', isoa5: 'a5', isoa6: 'a6',
        isob4: 'b4', isob5: 'b5',
        northamericaletter: 'letter', northamericanlegal: 'legal',
        northamericanledger: 'ledger', northamericanexecutive: 'executive',
      }
      return aliases[normalized] || normalized
    }

    function populatePaperSizes(paperSizes, preferredSize) {
      const paperSelect = document.getElementById('paper-size')
      availablePaperSizes = paperSizes
      paperSelect.innerHTML = availablePaperSizes.map((paper, index) =>
        '<option value="' + index + '">' + paper.name.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;') + '</option>'
      ).join('')
      paperSelect.disabled = !availablePaperSizes.length
      if (availablePaperSizes.length) {
        const target = preferredSize || { width: originalWidthMm, height: originalHeightMm }
        const bestIndex = availablePaperSizes.reduce((best, paper, index) => {
          const hasDimensions = Number.isFinite(target.width) && Number.isFinite(target.height) && target.width > 0 && target.height > 0
          const nameMatches = Boolean(target.name) && canonicalPaperName(paper.name) === canonicalPaperName(target.name)
          if (nameMatches && canonicalPaperName(target.name) !== 'custom') return { index, score: -1 }
          const direct = hasDimensions ? Math.abs(paper.width - target.width) + Math.abs(paper.height - target.height) : Number.POSITIVE_INFINITY
          const rotated = hasDimensions ? Math.abs(paper.height - target.width) + Math.abs(paper.width - target.height) : Number.POSITIVE_INFINITY
          const score = Math.min(direct, rotated) + (nameMatches ? 0 : 0.001)
          return score < best.score ? { index, score } : best
        }, { index: 0, score: Number.POSITIVE_INFINITY }).index
        paperSelect.value = String(bestIndex)
        changePaper()
      }
    }

    function applyPrinterConfiguration(configuration, applyDriverOrientation = false) {
      if (applyDriverOrientation && configuration.orientation) orientationMode = configuration.orientation
      if (typeof configuration.color === 'boolean') {
        document.getElementById('grayscale').checked = !configuration.color
      }
      if (configuration.duplexMode) {
        document.getElementById('duplex-enabled').checked = configuration.duplexMode !== 'simplex'
        const duplexRadio = document.querySelector('input[name="duplex"][value="' + configuration.duplexMode + '"]')
        if (duplexRadio) duplexRadio.checked = true
        toggleDuplex()
      }
    }

    async function openPrinterPreferences() {
      const button = document.getElementById('printer-preferences')
      const printerSelect = document.getElementById('printer-select')
      const requestedPrinterName = selectedPrinterName
      if (!requestedPrinterName || button.disabled) return
      button.disabled = true
      printerSelect.disabled = true
      document.getElementById('status').textContent = 'Opening printer driver preferences…'
      try {
        const result = await window.polaroidEngine.openPrinterPreferences(requestedPrinterName, selectedPaperSize ? {
          name: selectedPaperSize.name,
          width: selectedPaperSize.width,
          height: selectedPaperSize.height,
          orientation: paperWidth > paperHeight ? 'landscape' : 'portrait',
        } : undefined)
        if (!result.ok) throw new Error(result.error || 'Unable to open printer driver preferences.')
        if (selectedPrinterName !== requestedPrinterName) return
        const configuration = result.configuration || {}
        applyPrinterConfiguration(configuration, true)
        const hasDriverPaperDefault = Boolean(configuration.paperSize) ||
          (Number.isFinite(configuration.paperWidth) && Number.isFinite(configuration.paperHeight))
        const preferredPaper = hasDriverPaperDefault ? {
          name: configuration.paperSize || '',
          width: configuration.paperWidth,
          height: configuration.paperHeight,
        } : selectedPaperSize
        const hasReadBackSettings = Object.values(configuration).some((value) => value !== null && value !== undefined)
        await changePrinter(preferredPaper, true, hasReadBackSettings ? configuration : null)
        applyOrientation()
        updatePreview()
        document.getElementById('status').textContent = result.warning || (hasReadBackSettings
          ? 'Driver preferences synchronized with the print options.'
          : 'Driver preferences closed. The driver settings could not be read back; paper sizes were refreshed.')
      } catch (error) {
        document.getElementById('status').textContent = error instanceof Error ? error.message : 'Unable to open printer driver preferences.'
      } finally {
        printerSelect.disabled = false
        button.disabled = !selectedPrinterName
      }
    }

    async function loadPrinters() {
      const select = document.getElementById('printer-select')
      try {
        const result = await window.polaroidEngine.listPrinters()
        if (result.error || !result.printers.length) {
          select.innerHTML = '<option value="">No printers available</option>'
          document.getElementById('status').textContent = result.error || 'No printers are installed.'
          return
        }
        select.innerHTML = result.printers.map((printer) =>
          '<option value="' + printer.name.replace(/&/g, '&amp;').replace(/"/g, '&quot;') + '">' +
          printer.displayName.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;') +
          (printer.isDefault ? ' (Default)' : '') + '</option>'
        ).join('')
        const savedPrinterName = await window.polaroidEngine.getLastSelectedPrinter()
        const savedPrinter = savedPrinterName
          ? result.printers.find((printer) => printer.name === savedPrinterName)
          : undefined
        const defaultPrinter = result.printers.find((printer) => printer.isDefault) || result.printers[0]
        select.value = (savedPrinter || defaultPrinter).name
        await changePrinter()
        if (savedPrinterName && !savedPrinter) {
          document.getElementById('status').textContent = 'Previously selected printer is unavailable. A temporary printer has been selected; your saved choice has been kept.'
        }
      } catch (error) {
        select.innerHTML = '<option value="">Unable to list printers</option>'
        document.getElementById('status').textContent = error instanceof Error ? error.message : 'Unable to list printers.'
      }
    }

    function setOrientation(value) {
      orientationMode = value
      applyOrientation()
      updatePreview()
      if (fitMode) fitPreview()
    }

    function setScale(value) {
      scale = Math.max(10, Math.min(200, Number(value) || 100))
      document.getElementById('scale-range').value = scale
      document.getElementById('scale-number').value = scale
      updatePreview()
    }

    function updateSizeMode() {
      sizeMode = document.querySelector('input[name="size-mode"]:checked').value
      document.getElementById('custom-scale-field').hidden = sizeMode !== 'custom'
      updatePreview()
    }

    function setLayoutMode(mode) {
      layoutMode = mode
      layoutPreviewPage = 0
      document.querySelectorAll('.mode-tabs button').forEach((button) => {
        button.classList.toggle('active', button.dataset.mode === mode)
      })
      document.getElementById('size-options').hidden = mode !== 'size'
      document.getElementById('multiple-options').hidden = mode !== 'multiple'
      updatePreview()
      if (fitMode) fitPreview()
    }

    function toggleDuplex() {
      document.getElementById('duplex-options').hidden = !document.getElementById('duplex-enabled').checked
    }

    function updateSelectionControls() {
      const selection = document.querySelector('input[name="page-selection"]:checked').value
      document.getElementById('page-range-field').hidden = selection !== 'range'
      layoutPreviewPage = 0
      updatePreview()
    }

    function toggleCenter() {
      center = document.getElementById('center-image').checked
      updatePreview()
    }

    function setPosition() {
      center = false
      document.getElementById('center-image').checked = false
      positionX = Number(document.getElementById('position-x').value) || 0
      positionY = Number(document.getElementById('position-y').value) || 0
      updatePreview()
    }

    artworks.forEach((artwork) => {
      artwork.addEventListener('pointerdown', (event) => {
        if (event.button !== 0) return
        center = false
        document.getElementById('center-image').checked = false
        positionX = Number(document.getElementById('position-x').value) || 0
        positionY = Number(document.getElementById('position-y').value) || 0
        drag = { x: event.clientX, y: event.clientY, positionX, positionY }
        artwork.classList.add('dragging')
        artwork.setPointerCapture(event.pointerId)
      })
      artwork.addEventListener('pointermove', (event) => {
        if (!drag) return
        const pixelsPerMm = mmToPx * zoom / 100
        positionX = drag.positionX + (event.clientX - drag.x) / pixelsPerMm
        positionY = drag.positionY + (event.clientY - drag.y) / pixelsPerMm
        document.getElementById('position-x').value = positionX.toFixed(1)
        document.getElementById('position-y').value = positionY.toFixed(1)
        updatePreview()
      })
      artwork.addEventListener('pointerup', () => { drag = null; artwork.classList.remove('dragging') })
      artwork.addEventListener('pointercancel', () => { drag = null; artwork.classList.remove('dragging') })
    })

    function selectedPageIndexes() {
      const selection = document.querySelector('input[name="page-selection"]:checked').value
      if (selection === 'all') return pageRows.map((_, index) => index)
      if (selection === 'current') return [currentPage]

      const input = document.getElementById('page-range').value.trim()
      if (!input) throw new Error('Enter the page numbers to print.')
      const result = []
      for (const part of input.split(',')) {
        const match = part.trim().match(/^(\\d+)(?:\\s*-\\s*(\\d+))?$/)
        if (!match) throw new Error('Enter a page range such as 1-3, 5.')
        const first = Number(match[1])
        const last = Number(match[2] || match[1])
        if (first < 1 || last < first || last > pageRows.length) {
          throw new Error('Page numbers must be between 1 and ' + pageRows.length + '.')
        }
        for (let page = first; page <= last; page++) {
          if (!result.includes(page - 1)) result.push(page - 1)
        }
      }
      if (!result.length) throw new Error('Select at least one page to print.')
      return result
    }

    function createOutputPage() {
      const output = document.createElement('div')
      output.className = 'print-output-page'
      output.style.setProperty('--paper-width', paperWidth + 'mm')
      output.style.setProperty('--paper-height', paperHeight + 'mm')
      output.style.width = paperWidth + 'mm'
      output.style.height = paperHeight + 'mm'
      output.style.transform = 'scale(' + Math.max(0.1, zoom / 100) + ')'
      output.style.transformOrigin = 'top left'
      outputContainer.appendChild(output)
      return output
    }

    function placeArtwork(output, pageIndex, left, top, artworkScale) {
      const artwork = artworks[pageIndex].cloneNode(true)
      artwork.className = 'print-artwork'
      artwork.removeAttribute('style')
      artwork.style.left = left + 'mm'
      artwork.style.top = top + 'mm'
      artwork.style.width = originalWidthMm + 'mm'
      artwork.style.height = originalHeightMm + 'mm'
      artwork.style.transform = 'scale(' + artworkScale + ')'
      output.appendChild(artwork)
    }

    function placeFittedArtwork(output, pageIndex, left, top, width, height) {
      const factor = Math.min(width / originalWidthMm, height / originalHeightMm)
      const renderedWidth = originalWidthMm * factor
      const renderedHeight = originalHeightMm * factor
      placeArtwork(
        output,
        pageIndex,
        left + (width - renderedWidth) / 2,
        top + (height - renderedHeight) / 2,
        factor,
      )
    }

    function buildSizePages(indexes) {
      const percent = sizeScale() / 100
      const x = center ? (paperWidth - originalWidthMm * percent) / 2 : positionX
      const y = center ? (paperHeight - originalHeightMm * percent) / 2 : positionY
      for (const index of indexes) {
        placeArtwork(createOutputPage(), index, x, y, percent)
      }
    }

    function buildMultiplePages(indexes) {
      const count = Number(document.getElementById('pages-per-sheet').value)
      const grid = {
        2: { columns: 2, rows: 1 },
        4: { columns: 2, rows: 2 },
        6: { columns: 2, rows: 3 },
        9: { columns: 3, rows: 3 },
        16: { columns: 4, rows: 4 },
      }[count]
      if (!grid) throw new Error('Select a supported pages-per-sheet setting.')

      const order = document.getElementById('page-order').value
      const positions = []
      for (let row = 0; row < grid.rows; row++) {
        for (let column = 0; column < grid.columns; column++) positions.push({ row, column })
      }
      if (order.startsWith('vertical')) {
        positions.sort((a, b) => a.column - b.column || a.row - b.row)
      }
      if (order.endsWith('reverse')) positions.reverse()

      for (let offset = 0; offset < indexes.length; offset += count) {
        const output = createOutputPage()
        indexes.slice(offset, offset + count).forEach((pageIndex, itemIndex) => {
          const position = positions[itemIndex]
          const cellWidth = paperWidth / grid.columns
          const cellHeight = paperHeight / grid.rows
          placeFittedArtwork(
            output,
            pageIndex,
            position.column * cellWidth,
            position.row * cellHeight,
            cellWidth,
            cellHeight,
          )
        })
      }
    }

    function refreshLayoutPreview() {
      layoutPreview.innerHTML = ''
      if (layoutMode === 'size') {
        layoutPreview.hidden = true
        document.querySelector('.pages').style.display = ''
        return
      }

      layoutPreview.hidden = false
      document.querySelector('.pages').style.display = 'none'
      const zoomScale = Math.max(0.1, zoom / 100)
      layoutPreview.style.width = paperWidth * mmToPx * zoomScale + 'px'
      layoutPreview.style.height = paperHeight * mmToPx * zoomScale + 'px'
      outputContainer = layoutPreview
      try {
        const indexes = selectedPageIndexes()
        buildMultiplePages(indexes)
        layoutPreviewPageCount = layoutPreview.children.length
        layoutPreviewPage = Math.max(0, Math.min(layoutPreviewPageCount - 1, layoutPreviewPage))
        Array.from(layoutPreview.children).forEach((page, index) => {
          page.style.display = index === layoutPreviewPage ? 'block' : 'none'
        })
        document.getElementById('page-label').textContent = 'Sheet ' + (layoutPreviewPage + 1) + ' of ' + layoutPreviewPageCount
      } catch {
        layoutPreviewPageCount = 1
        layoutPreviewPage = 0
        layoutPreview.textContent = 'Enter a valid page selection to preview this layout.'
        layoutPreview.style.color = '#a0a4ab'
      } finally {
        outputContainer = printPages
      }
    }

    async function printSheet() {
      const status = document.getElementById('status')
      const printButton = document.getElementById('print-button')
      if (isPrinting) return
      const copies = Number(document.getElementById('copies').value)
      if (!selectedPrinterName || !selectedPaperSize) {
        status.textContent = 'Select a printer and a driver-supported paper size.'
        return
      }
      if (!Number.isInteger(copies) || copies < 1 || copies > 999) {
        status.textContent = 'Copies must be a whole number from 1 to 999.'
        return
      }
      isPrinting = true
      printButton.disabled = true
      printButton.textContent = 'Printing…'
      try {
        const indexes = selectedPageIndexes()
        printPages.innerHTML = ''
        outputContainer = printPages
        if (layoutMode === 'size') buildSizePages(indexes)
        else buildMultiplePages(indexes)

        status.textContent = 'Sending ' + printPages.children.length + ' sheet(s) to the printer…'
        const duplexEnabled = document.getElementById('duplex-enabled').checked
        const result = await window.polaroidEngine.printPreviewPage({
          printerName: selectedPrinterName,
          paperWidth,
          paperHeight,
          copies,
          color: !document.getElementById('grayscale').checked,
          collate: document.getElementById('collate').checked,
          duplexMode: duplexEnabled
            ? document.querySelector('input[name="duplex"]:checked').value
            : 'simplex',
        })
        if (result.ok) {
          await window.polaroidEngine.closePrintPreview()
        } else {
          status.textContent = result.error || 'Unable to send the print job.'
        }
      } catch (error) {
        status.textContent = error instanceof Error ? error.message : 'Unable to prepare the print job.'
      } finally {
        isPrinting = false
        if (printButton?.isConnected) {
          printButton.disabled = false
          printButton.textContent = 'Print'
        }
      }
    }
    window.addEventListener('keydown', (event) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'p') {
        event.preventDefault()
        printSheet()
      }
    })
    window.addEventListener('resize', () => { if (fitMode) fitPreview() })
    fitPreview()
    loadPrinters()
  </script>
</body>
</html>`
}

ipcMain.handle('skycut-select-hotfolder', async () => {
  const result = await dialog.showOpenDialog({ title: 'Select Skycut Hot Folder', properties: ['openDirectory', 'createDirectory'] })
  return result.canceled || !result.filePaths[0] ? { canceled: true } : { canceled: false, directory: result.filePaths[0] }
})

ipcMain.handle('skycut-start-hotfolder', async (_event, directory: string) => {
  try {
    if (typeof directory !== 'string' || !directory.trim()) throw new Error('Choose a valid hot folder.')
    const resolved = path.resolve(directory)
    const info = await fs.promises.stat(resolved)
    if (!info.isDirectory()) throw new Error('The selected hot folder is not a directory.')
    skycutHotFolderWatcher?.close()
    skycutHotFolderPath = resolved
    skycutHotFolderWatcher = fs.watch(resolved, { persistent: false }, (_eventType, filename) => {
      if (!filename) return
      const name = filename.toString()
      if (!/\.(png|jpe?g|webp)$/i.test(name)) return
      const filePath = path.resolve(resolved, name)
      if (skycutHotFolderPending.has(filePath)) return
      skycutHotFolderPending.add(filePath)
      setTimeout(async () => {
        try {
          let previousSize = -1
          let stableStat: Stats | null = null
          for (let attempt = 0; attempt < 5; attempt += 1) {
            const stat = await fs.promises.stat(filePath)
            if (!stat.isFile() || stat.size < 1 || stat.size > 100 * 1024 * 1024) break
            if (stat.size === previousSize) { stableStat = stat; break }
            previousSize = stat.size
            await new Promise(resolve => setTimeout(resolve, 300))
          }
          if (stableStat) {
            win?.webContents.send('skycut-hotfolder-file', { filePath, fileName: path.basename(filePath), size: stableStat.size, modifiedAt: stableStat.mtimeMs })
          }
        } catch {
          // The file may have been moved or removed before the copy completed.
        } finally {
          skycutHotFolderPending.delete(filePath)
        }
      }, 600)
    })
    skycutHotFolderWatcher.on('error', error => {
      skycutHotFolderWatcher?.close()
      skycutHotFolderWatcher = null
      win?.webContents.send('skycut-hotfolder-error', error.message)
    })
    return { ok: true, directory: resolved }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : 'Unable to watch the hot folder.' }
  }
})

ipcMain.handle('skycut-stop-hotfolder', async () => {
  skycutHotFolderWatcher?.close()
  skycutHotFolderWatcher = null
  skycutHotFolderPath = null
  skycutHotFolderPending.clear()
  return { ok: true }
})

ipcMain.handle('skycut-read-hotfolder-file', async (_event, filePath: string) => {
  try {
    if (!skycutHotFolderPath || typeof filePath !== 'string') throw new Error('The hot folder is not active.')
    const root = path.resolve(skycutHotFolderPath)
    const target = path.resolve(filePath)
    const relative = path.relative(root, target)
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('The file is outside the active hot folder.')
    if (!/\.(png|jpe?g|webp)$/i.test(target)) throw new Error('Only PNG, JPEG and WebP artwork files are supported.')
    const stat = await fs.promises.stat(target)
    if (!stat.isFile() || stat.size < 1 || stat.size > 100 * 1024 * 1024) throw new Error('The artwork file is empty or exceeds the 100 MB limit.')
    const data = await fs.promises.readFile(target)
    const mime = /\.png$/i.test(target) ? 'image/png' : /\.webp$/i.test(target) ? 'image/webp' : 'image/jpeg'
    return { ok: true, fileName: path.basename(target), dataUrl: `data:${mime};base64,${data.toString('base64')}` }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : 'Unable to read the hot-folder artwork.' }
  }
})

ipcMain.handle('save-skycut-plt-batch', async (_event, payload: { files: Array<{ fileName: string; bytes: ArrayBuffer }> }) => {
  try {
    if (!Array.isArray(payload?.files) || payload.files.length < 1 || payload.files.length > 256 || payload.files.some(file => !file || typeof file.fileName !== 'string' || !(file.bytes instanceof ArrayBuffer) || file.bytes.byteLength < 1 || file.bytes.byteLength > 100 * 1024 * 1024)) {
      return { ok: false, error: 'The PLT tile batch is invalid or exceeds the file limits.' }
    }
    const selection = await dialog.showOpenDialog({ title: 'Choose folder for Skycut tile PLT files', properties: ['openDirectory', 'createDirectory'] })
    if (selection.canceled || !selection.filePaths[0]) return { ok: false, canceled: true }
    const directory = selection.filePaths[0]
    const savedFiles: string[] = []
    for (const file of payload.files) {
      const safeName = file.fileName.replace(/[<>:"/\\|?*]/g, '_')
      const finalName = safeName.toLowerCase().endsWith('.plt') ? safeName : safeName + '.plt'
      const extension = path.extname(finalName)
      const baseName = finalName.slice(0, -extension.length)
      let outputPath = path.join(directory, finalName)
      let suffix = 2
      while (true) {
        try {
          await fs.promises.writeFile(outputPath, Buffer.from(file.bytes), { flag: 'wx' })
          break
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
          outputPath = path.join(directory, `${baseName} (${suffix++})${extension}`)
        }
      }
      savedFiles.push(outputPath)
    }
    return { ok: true, directory, count: savedFiles.length, files: savedFiles }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : 'Unable to save the Skycut tile files.' }
  }
})

ipcMain.handle('save-binary-file', async (_event, payload: { bytes: ArrayBuffer; defaultName: string; extension: 'plt'; filterName: string }) => {
  try {
    if (!payload || !(payload.bytes instanceof ArrayBuffer) || payload.bytes.byteLength < 1 || payload.bytes.byteLength > 100 * 1024 * 1024 || payload.extension !== 'plt') {
      return { ok: false, error: 'The plotter file data is invalid or too large.' }
    }
    const safeName = typeof payload.defaultName === 'string' && payload.defaultName.trim()
      ? payload.defaultName.replace(/[<>:"/\\|?*]/g, '_')
      : 'Skycut-Cut-Paths.plt'
    const defaultName = safeName.toLowerCase().endsWith('.plt') ? safeName : safeName + '.plt'
    const { canceled, filePath } = await dialog.showSaveDialog({
      title: 'Export Skycut PLT cutting file',
      defaultPath: defaultName,
      filters: [{ name: payload.filterName || 'PLT Plotter File', extensions: ['plt'] }],
    })
    if (canceled || !filePath) return { ok: false, canceled: true }
    const normalizedPath = filePath.toLowerCase().endsWith('.plt') ? filePath : filePath + '.plt'
    await fs.promises.writeFile(normalizedPath, Buffer.from(payload.bytes))
    return { ok: true, filePath: normalizedPath }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : 'Unable to save the plotter file.' }
  }
})

ipcMain.handle('save-booklet-pdf', async (_event, payload: { bytes: ArrayBuffer; defaultName: string; openAfterSave: boolean; additionalFiles?: Array<{ fileName: string; bytes: ArrayBuffer }> }) => {
  try {
    if (!payload || !(payload.bytes instanceof ArrayBuffer) || payload.bytes.byteLength < 8 || payload.bytes.byteLength > 500 * 1024 * 1024) {
      return { ok: false, error: 'The booklet PDF data is invalid or too large.' }
    }
    const defaultName = typeof payload.defaultName === 'string' && payload.defaultName.trim()
      ? payload.defaultName.replace(/[<>:"/\\|?*]/g, '_')
      : 'Booklet.pdf'
    if (payload.additionalFiles?.length) {
      if (payload.additionalFiles.some(file => !file || typeof file.fileName !== 'string' || !(file.bytes instanceof ArrayBuffer) || file.bytes.byteLength < 8 || file.bytes.byteLength > 500 * 1024 * 1024)) {
        return { ok: false, error: 'One or more booklet side PDFs are invalid or too large.' }
      }
      const { canceled, filePaths } = await dialog.showOpenDialog({
        title: 'Choose folder for separate booklet sides',
        properties: ['openDirectory', 'createDirectory'],
      })
      if (canceled || !filePaths[0]) return { ok: false, canceled: true }
      const files = [{ fileName: defaultName, bytes: payload.bytes }, ...payload.additionalFiles]
      const savedPaths: string[] = []
      for (const file of files) {
        const safeName = file.fileName.replace(/[<>:"/\\|?*]/g, '_')
        const finalName = safeName.toLowerCase().endsWith('.pdf') ? safeName : `${safeName}.pdf`
        const outputPath = path.join(filePaths[0], finalName)
        await fs.promises.writeFile(outputPath, Buffer.from(file.bytes))
        savedPaths.push(outputPath)
      }
      if (payload.openAfterSave && savedPaths[0]) {
        const openError = await shell.openPath(savedPaths[0])
        if (openError) return { ok: false, filePath: savedPaths[0], error: `PDFs saved, but could not open the front-side PDF: ${openError}` }
      }
      return { ok: true, filePath: savedPaths[0] }
    }
    const { canceled, filePath } = await dialog.showSaveDialog({
      title: payload.openAfterSave ? 'Save booklet PDF for printing' : 'Export booklet PDF',
      defaultPath: defaultName.toLowerCase().endsWith('.pdf') ? defaultName : `${defaultName}.pdf`,
      filters: [{ name: 'PDF Document', extensions: ['pdf'] }],
    })
    if (canceled || !filePath) return { ok: false, canceled: true }
    const normalizedPath = filePath.toLowerCase().endsWith('.pdf') ? filePath : `${filePath}.pdf`
    await fs.promises.writeFile(normalizedPath, Buffer.from(payload.bytes))
    if (payload.openAfterSave) {
      const openError = await shell.openPath(normalizedPath)
      if (openError) return { ok: false, filePath: normalizedPath, error: `PDF saved, but could not open it: ${openError}` }
    }
    return { ok: true, filePath: normalizedPath }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : 'Unable to save booklet PDF.' }
  }
})

ipcMain.handle('open-print-preview', async (_event, payload: PrintPreviewPayload) => {
  let directory: string | null = null
  let previewWindow: BrowserWindow | null = null
  try {
    const html = createPrintPreviewHtml(payload)
    if (printPreviewWindow && !printPreviewWindow.isDestroyed()) {
      printPreviewWindow.close()
    }

    directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'polaroid-print-preview-'))
    const previewDirectory = directory
    const previewPath = path.join(previewDirectory, 'preview.html')
    await fs.promises.writeFile(previewPath, html, 'utf8')

    previewWindow = new BrowserWindow({
      width: 1100,
      height: 850,
      minWidth: 700,
      minHeight: 520,
      title: 'Polaroid Print Preview',
      icon: getAppIconPath(),
      backgroundColor: '#20252b',
      webPreferences: {
        preload: path.join(__dirname, 'preload.mjs'),
      },
    })
    const openedWindow = previewWindow
    printPreviewWindow = openedWindow
    openedWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    openedWindow.on('closed', () => {
      if (printPreviewWindow === openedWindow) {
        printPreviewWindow = null
      }
      void fs.promises.rm(previewDirectory, { recursive: true, force: true })
    })
    await openedWindow.loadFile(previewPath)
    openedWindow.show()
    return { ok: true }
  } catch (error) {
    if (previewWindow && !previewWindow.isDestroyed()) {
      previewWindow.close()
      previewWindow.destroy()
    }
    if (printPreviewWindow === previewWindow) {
      printPreviewWindow = null
    }
    if (directory) await fs.promises.rm(directory, { recursive: true, force: true })
    return { ok: false, error: error instanceof Error ? error.message : 'Unable to open print preview.' }
  }
})

ipcMain.handle('close-print-preview', (event) => {
  const sourceWindow = BrowserWindow.fromWebContents(event.sender)
  if (sourceWindow && sourceWindow === printPreviewWindow && !sourceWindow.isDestroyed()) {
    sourceWindow.close()
  }
})

ipcMain.handle('print-preview-page', async (event, options: PrintJobOptions) => {
  const sourceWindow = BrowserWindow.fromWebContents(event.sender)
  if (!sourceWindow || sourceWindow !== printPreviewWindow || sourceWindow.isDestroyed()) {
    return { ok: false, error: 'The print preview window is no longer available.' }
  }

  if (
    !options ||
    typeof options.printerName !== 'string' ||
    !options.printerName.trim() ||
    !Number.isInteger(options.copies) ||
    options.copies < 1 ||
    options.copies > 999 ||
    typeof options.color !== 'boolean' ||
    typeof options.collate !== 'boolean' ||
    !['simplex', 'shortEdge', 'longEdge'].includes(options.duplexMode)
  ) {
    return { ok: false, error: 'The print settings are invalid.' }
  }

  if (
    !Number.isFinite(options.paperWidth) ||
    !Number.isFinite(options.paperHeight) ||
    options.paperWidth <= 0 ||
    options.paperHeight <= 0 ||
    options.paperWidth > 2000 ||
    options.paperHeight > 2000
  ) {
    return { ok: false, error: 'The selected paper size is invalid.' }
  }

  try {
    const printers = await sourceWindow.webContents.getPrintersAsync()
    const printer = printers.find((item) => item.name === options.printerName)
    if (!printer) return { ok: false, error: 'The selected printer is no longer available.' }
    const supportedSizes = await getDriverPaperSizes(printer.name, printer.options)
    const matchesMedia = supportedSizes.some((size) =>
      (Math.abs(size.width - options.paperWidth) < 0.1 && Math.abs(size.height - options.paperHeight) < 0.1) ||
      (Math.abs(size.width - options.paperHeight) < 0.1 && Math.abs(size.height - options.paperWidth) < 0.1),
    )
    if (!matchesMedia) return { ok: false, error: 'The selected paper size is not supported by this printer.' }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : 'Unable to validate printer settings.' }
  }

  return new Promise<{ ok: boolean; error?: string }>((resolve) => {
    sourceWindow.webContents.print({
      silent: true,
      printBackground: true,
      deviceName: options.printerName,
      copies: options.copies,
      color: options.color,
      collate: options.collate,
      duplexMode: options.duplexMode,
      landscape: options.paperWidth > options.paperHeight,
      margins: { marginType: 'none' },
      pageSize: {
        width: Math.round(Math.min(options.paperWidth, options.paperHeight) * 1000),
        height: Math.round(Math.max(options.paperWidth, options.paperHeight) * 1000),
      },
    }, (success, failureReason) => {
      resolve(success ? { ok: true } : { ok: false, error: failureReason || 'Printing was cancelled.' })
    })
  })
})

function sendMenuAction(action: string, payload?: unknown) {
  win?.webContents.send('menu-action', action, payload)
}

function buildAppMenu() {
  const template: MenuItemConstructorOptions[] = [
    {
      label: 'File',
      submenu: [
        { label: 'Add Photos', click: () => sendMenuAction('add-photos') },
        {
          label: 'Auto-correct import',
          type: 'checkbox',
          checked: false,
          click: (item) => sendMenuAction('toggle-auto-import', item.checked),
        },
        { type: 'separator' },
        // registerAccelerator:false = shown in the menu, but App.tsx's own Ctrl+S / Ctrl+O handler does the work (no double trigger)
        { label: 'Open Project', accelerator: 'CmdOrCtrl+O', registerAccelerator: false, click: () => sendMenuAction('open-project') },
        {
          label: 'Recent Files',
          submenu: (() => {
            const recentFiles = loadRecentFiles()
            if (recentFiles.length === 0) {
              return [{ label: 'No Recent Files', enabled: false }]
            }
            return [
              ...recentFiles.map((filePath) => ({
                label: path.basename(filePath),
                toolTip: filePath,
                click: async () => {
                  try {
                    const project = await readProjectFile(filePath)
                    addRecentFile(filePath)
                    sendMenuAction('open-recent-project', { project })
                  } catch (error) {
                    sendMenuAction('open-recent-project', {
                      error: error instanceof Error ? error.message : 'Unable to open project.',
                    })
                  }
                },
              })),
              { type: 'separator' as const },
              {
                label: 'Clear Recent',
                click: () => {
                  saveRecentFiles([])
                  buildAppMenu()
                },
              },
            ]
          })(),
        },
        { label: 'Save Project', accelerator: 'CmdOrCtrl+S', registerAccelerator: false, click: () => sendMenuAction('save-project') },
        { label: 'Recover Autosave', click: () => sendMenuAction('recover') },
        { type: 'separator' },
        { label: 'Export…', click: () => sendMenuAction('export') },
        {
          label: 'Export Individual Images…',
          submenu: [
            { label: 'As JPEG', click: () => sendMenuAction('export-edited-images', 'jpg') },
            { label: 'As PNG', click: () => sendMenuAction('export-edited-images', 'png') },
          ],
        },
        { label: 'Print Preview…', accelerator: 'CmdOrCtrl+P', registerAccelerator: false, click: () => sendMenuAction('print-preview') },
        { type: 'separator' },
        { role: 'quit' },
      ],
    },
    {
      label: 'Edit',
      submenu: [
        { label: 'Undo', accelerator: 'CmdOrCtrl+Z', registerAccelerator: false, click: () => sendMenuAction('undo') },
        { label: 'Redo', accelerator: 'CmdOrCtrl+Shift+Z', registerAccelerator: false, click: () => sendMenuAction('redo') },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { role: 'selectAll' },
      ],
    },
    { role: 'viewMenu' },
    { role: 'windowMenu' },
    {
      label: 'Help',
      submenu: [
        {
          label: 'Clear Cache…',
          click: async () => {
            const confirmation = await dialog.showMessageBox({
              type: 'question',
              buttons: ['Clear Cache', 'Cancel'],
              defaultId: 1,
              cancelId: 1,
              message: 'Clear the app cache?',
              detail: 'This removes temporary Chromium cache files only. Projects and autosaves are not affected.',
            })
            if (confirmation.response !== 0) return

            try {
              await session.defaultSession.clearCache()
              await dialog.showMessageBox({
                type: 'info',
                buttons: ['OK'],
                message: 'Cache cleared.',
              })
            } catch (error) {
              await dialog.showMessageBox({
                type: 'error',
                buttons: ['OK'],
                message: 'Unable to clear the cache.',
                detail: error instanceof Error ? error.message : String(error),
              })
            }
          },
        },
        { type: 'separator' },
        { role: 'toggleDevTools' },
      ],
    },
  ]

  Menu.setApplicationMenu(Menu.buildFromTemplate(template))
}
function createWindow() {
  win = new BrowserWindow({
    icon: getAppIconPath(),
    webPreferences: {
      preload: path.join(__dirname, 'preload.mjs'),
      webSecurity: false,
    },
  })

  win.webContents.on('did-finish-load', () => {
    win?.webContents.send('main-process-message', new Date().toLocaleString())
  })

  if (VITE_DEV_SERVER_URL) {
    win.loadURL(VITE_DEV_SERVER_URL)
  } else {
    win.loadFile(path.join(RENDERER_DIST, 'index.html'))
  }
}

app.on('before-quit', () => { skycutHotFolderWatcher?.close(); skycutHotFolderWatcher = null })

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit()
    win = null
  }
})

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) {
    createWindow()
  }
})

app.whenReady().then(() => {
  protocol.handle('polaroid-file', async (request) => {
    try {
      // URL format: polaroid-file://local/<encodedFilePath>
      const parsed = new URL(request.url)
      const pathname = parsed.pathname.startsWith('/') ? parsed.pathname.slice(1) : parsed.pathname
      const rawPath = decodeURIComponent(pathname)
      const ext = path.extname(rawPath).toLowerCase()

      let finalPath = rawPath
      if (ext === '.heic' || ext === '.heif') {
        finalPath = await convertHeicToJpegCached(rawPath)
      }

      return await net.fetch(pathToFileURL(finalPath).toString())
    } catch (err) {
      return new Response(`Failed to load file: ${err instanceof Error ? err.message : String(err)}`, { status: 404 })
    }
  })

  buildAppMenu()
  createWindow()
})
