import QRCode from 'qrcode'
import type { ExportOrientation } from '../types'

export type PresetKey = 'mini' | 'instax-max' | 'polaroid-600'
export type PaperSizeKey = 'A4' | '13x19' | '13x9.5'
export type ExportFillOrder = 'columns-first' | 'rows-first'

export type AdjustmentSettings = {
  exposure: number
  brightness: number
  contrast: number
  levelsBlack: number
  levelsMid: number
  levelsWhite: number
  highlights: number
  shadows: number
  saturation: number
  vibrance: number
  hue: number
  sharpen: number
  noiseReduction: number
  temperature: number
  tint: number
  vignette: number
  fillBlur?: boolean
}

export type AdjustmentOperation = {
  type:
  | 'exposure'
  | 'brightness'
  | 'contrast'
  | 'levelsBlack'
  | 'levelsMid'
  | 'levelsWhite'
  | 'highlights'
  | 'shadows'
  | 'saturation'
  | 'vibrance'
  | 'hue'
  | 'sharpen'
  | 'noiseReduction'
  | 'temperature'
  | 'tint'
  | 'vignette'
  value: number
}

export type PresetDefinition = {
  key: PresetKey
  label: string
  frameW: number
  frameH: number
  photoW: number
  photoH: number
  offsetX: number
  offsetY: number
}

export const defaultSettings: AdjustmentSettings = {
  exposure: 1,
  brightness: 1.3,
  contrast: 1.1,
  levelsBlack: 0,
  levelsMid: 1,
  levelsWhite: 1,
  highlights: 1,
  shadows: 0,
  saturation: 1.15,
  vibrance: 1,
  hue: 0,
  sharpen: 0,
  noiseReduction: 0,
  temperature: 0,
  tint: 0,
  vignette: 0,
  fillBlur: false,
}

export const PRESETS: Record<PresetKey, PresetDefinition> = {
  mini: {
    key: 'mini',
    label: 'Mini',
    frameW: 630,
    frameH: 1020,
    photoW: 550,
    photoH: 733,
    offsetX: 40,
    offsetY: 60,
  },
  'instax-max': {
    key: 'instax-max',
    label: 'Instax Max',
    frameW: 1253,
    frameH: 1015,
    photoW: 1170,
    photoH: 732,
    offsetX: 41,
    offsetY: 61,
  },
  'polaroid-600': {
    key: 'polaroid-600',
    label: 'Polaroid 600',
    frameW: 1015,
    frameH: 1251,
    photoW: 920,
    photoH: 920,
    offsetX: 47,
    offsetY: 73,
  },
}

export const PAPER_SIZES: Record<PaperSizeKey, { label: string; width: number; height: number }> = {
  A4: { label: 'A4', width: 2480, height: 3508 },
  '13x19': { label: '13x19', width: 3900, height: 5700 },
  '13x9.5': { label: '13x9.5', width: 3900, height: 2850 },
}

const JOB_CARD_WIDTH = 900
const JOB_CARD_HEIGHT = 300
const JOB_CARD_GAP = 16
const JOB_CARD_PADDING = 16
const JOB_CARD_EDGE_MARGIN = 80
const JOB_CARD_BOTTOM_MARGIN = 40
const JOB_CARD_QR_SIZE = 240
const CONTACT_CARD_VCARD = [
  'BEGIN:VCARD',
  'VERSION:3.0',
  'FN:BMS Prints',
  'ORG:BMS Prints',
  'TEL;TYPE=CELL:8015701204',
  'TEL;TYPE=CELL:9790886917',
  'URL:https://www.instagram.com/bmsprints/',
  'NOTE:WhatsApp: https://wa.me/914442139454?text=Hi',
  'END:VCARD',
].join('\r\n')

export type ExportJobCard = {
  x: number
  y: number
  width: number
  height: number
  qr: { x: number; y: number; width: number; height: number }
  lines: Array<{ text: string; x: number; y: number; fontSize: number; bold: boolean }>
}

function formatProcessedDate(date: Date): string {
  const year = date.getFullYear()
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

function formatReceivedDate(receivedAt: Array<number | undefined>): string {
  const validTimestamps = receivedAt.filter(
    (timestamp): timestamp is number => typeof timestamp === 'number' && Number.isFinite(timestamp),
  )
  if (receivedAt.length === 0 || validTimestamps.length !== receivedAt.length) {
    return 'Received: Unknown'
  }
  const dates = validTimestamps.map((timestamp) => formatProcessedDate(new Date(timestamp))).sort()
  const earliest = dates[0]
  const latest = dates[dates.length - 1]
  return earliest === latest ? `Received: ${earliest}` : `Received: ${earliest} to ${latest}`
}

export function createExportJobCard(
  presetKey: PresetKey,
  layout: { sheetW: number; sheetH: number },
  processedAt: Date,
  receivedAt: Array<number | undefined> = [],
  customerPhoneNumber = '',
): ExportJobCard {
  const x = layout.sheetW - JOB_CARD_EDGE_MARGIN - JOB_CARD_WIDTH
  const y = layout.sheetH - JOB_CARD_BOTTOM_MARGIN - JOB_CARD_HEIGHT
  const textX = x + JOB_CARD_PADDING
  const qr = {
    x: x + JOB_CARD_WIDTH - JOB_CARD_PADDING - JOB_CARD_QR_SIZE,
    y: y + JOB_CARD_PADDING,
    width: JOB_CARD_QR_SIZE,
    height: JOB_CARD_QR_SIZE,
  }

  return {
    x,
    y,
    width: JOB_CARD_WIDTH,
    height: JOB_CARD_HEIGHT,
    qr,
    lines: [
      { text: 'BMS Prints - Polaroids', x: textX, y: y + 42, fontSize: 32, bold: true },
      { text: formatReceivedDate(receivedAt), x: textX, y: y + 82, fontSize: 24, bold: false },
      { text: `Processed: ${formatProcessedDate(processedAt)}`, x: textX, y: y + 118, fontSize: 24, bold: false },
      { text: `Polaroid type: ${PRESETS[presetKey].label}`, x: textX, y: y + 154, fontSize: 24, bold: false },
      { text: 'Phone: 8015701204', x: textX, y: y + 226, fontSize: 22, bold: false },
      { text: 'Phone: 9790886917', x: textX, y: y + 262, fontSize: 22, bold: false },
      ...(customerPhoneNumber.trim() ? [{ text: `Customer phone: ${customerPhoneNumber.trim()}`, x: textX, y: y + 286, fontSize: 22, bold: false }] : []),
    ],
  }
}

export async function createExportJobCardQr(): Promise<HTMLCanvasElement> {
  const canvas = document.createElement('canvas')
  await QRCode.toCanvas(canvas, CONTACT_CARD_VCARD, {
    errorCorrectionLevel: 'M',
    margin: 2,
    width: JOB_CARD_QR_SIZE,
  })
  return canvas
}

export async function drawExportJobCard(
  context: CanvasRenderingContext2D,
  presetKey: PresetKey,
  layout: { sheetW: number; sheetH: number },
  processedAt: Date,
  receivedAt: Array<number | undefined> = [],
  customerPhoneNumber = '',
): Promise<void> {
  const card = createExportJobCard(presetKey, layout, processedAt, receivedAt, customerPhoneNumber)
  const qr = await createExportJobCardQr()
  context.save()
  context.fillStyle = '#ffffff'
  context.strokeStyle = '#000000'
  context.lineWidth = 2
  context.fillRect(card.x, card.y, card.width, card.height)
  context.strokeRect(card.x, card.y, card.width, card.height)
  context.fillStyle = '#000000'
  context.textAlign = 'left'
  context.textBaseline = 'alphabetic'
  for (const line of card.lines) {
    context.font = `${line.bold ? 'bold ' : ''}${line.fontSize}px Arial`
    context.fillText(line.text, line.x, line.y)
  }
  context.drawImage(qr, card.qr.x, card.qr.y, card.qr.width, card.qr.height)
  context.restore()
}

export function buildAdjustmentOperations(settings: AdjustmentSettings): AdjustmentOperation[] {
  const operations: AdjustmentOperation[] = []

  if (settings.exposure !== 1) operations.push({ type: 'exposure', value: settings.exposure })
  if (settings.brightness !== 1) operations.push({ type: 'brightness', value: settings.brightness })
  if (settings.contrast !== 1) operations.push({ type: 'contrast', value: settings.contrast })
  if (settings.levelsBlack !== 0) operations.push({ type: 'levelsBlack', value: settings.levelsBlack })
  if (settings.levelsMid !== 1) operations.push({ type: 'levelsMid', value: settings.levelsMid })
  if (settings.levelsWhite !== 1) operations.push({ type: 'levelsWhite', value: settings.levelsWhite })
  if (settings.highlights !== 1) operations.push({ type: 'highlights', value: settings.highlights })
  if (settings.shadows !== 0) operations.push({ type: 'shadows', value: settings.shadows })
  if (settings.saturation !== 1) operations.push({ type: 'saturation', value: settings.saturation })
  if (settings.vibrance !== 1) operations.push({ type: 'vibrance', value: settings.vibrance })
  if (settings.hue !== 0) operations.push({ type: 'hue', value: settings.hue })
  if (settings.temperature !== 0) operations.push({ type: 'temperature', value: settings.temperature })
  if ((settings.tint ?? 0) !== 0) operations.push({ type: 'tint', value: settings.tint ?? 0 })
  if (settings.sharpen > 0) operations.push({ type: 'sharpen', value: settings.sharpen })
  if (settings.noiseReduction > 0) operations.push({ type: 'noiseReduction', value: settings.noiseReduction })
  if (settings.vignette > 0) operations.push({ type: 'vignette', value: settings.vignette })

  return operations
}

export function fitImageToFrame(
  imageWidth: number,
  imageHeight: number,
  preset: PresetDefinition,
): { scale: number; width: number; height: number; offsetX: number; offsetY: number } {
  const scale = Math.min(preset.photoW / imageWidth, preset.photoH / imageHeight)
  const width = Math.round(imageWidth * scale)
  const height = Math.round(imageHeight * scale)

  return {
    scale,
    width,
    height,
    offsetX: preset.offsetX + (preset.photoW - width) / 2,
    offsetY: preset.offsetY + (preset.photoH - height) / 2,
  }
}

export interface GridOffset {
  offsetX: number
  offsetY: number
}

export function getSheetPhotoRange(
  pageIndex: number,
  photoCount: number,
  pageCount: number,
  pageCapacity: number,
  fillToCapacity: boolean,
): { start: number; end: number } {
  if (fillToCapacity) {
    const start = pageIndex * pageCapacity
    return { start, end: Math.min(photoCount, start + pageCapacity) }
  }

  return {
    start: Math.floor(pageIndex * photoCount / pageCount),
    end: Math.floor((pageIndex + 1) * photoCount / pageCount),
  }
}

export function getSheetGridDimensions(
  imageCount: number,
  layout: { cols: number; rows: number },
  fillOrder: ExportFillOrder,
): { cols: number; rows: number } {
  if (fillOrder === 'rows-first') {
    const rows = Math.max(1, Math.ceil(imageCount / layout.cols))
    return {
      cols: rows > 1 ? layout.cols : Math.max(1, imageCount),
      rows,
    }
  }

  const cols = Math.max(1, Math.ceil(imageCount / layout.rows))
  return {
    cols,
    rows: cols > 1 ? layout.rows : Math.max(1, imageCount),
  }
}

export function getSheetCell(
  index: number,
  layout: { cols: number; rows: number },
  fillOrder: ExportFillOrder,
): { col: number; row: number } {
  return fillOrder === 'rows-first'
    ? { col: index % layout.cols, row: Math.floor(index / layout.cols) }
    : { col: Math.floor(index / layout.rows), row: index % layout.rows }
}

export function buildSheetLayout(
  preset: PresetDefinition,
  imageCount: number,
  paperSize: PaperSizeKey = 'A4',
  offset: GridOffset = { offsetX: 0, offsetY: 0 },
  orientation?: ExportOrientation,
  includeJobCard = false,
): {
  cols: number
  rows: number
  sheetW: number
  sheetH: number
  marginX: number
  marginY: number
  markLength: number
} {
  const { width: baseW, height: baseH } = PAPER_SIZES[paperSize]
  const gridPresets: Record<string, [number, number, boolean]> = {
    'A4:mini': [5, 2, true],
    'A4:instax-max': [2, 2, true],
    'A4:polaroid-600': [2, 2, false],
    '13x19:polaroid-600': [5, 3, true],
  }

  const presetKey = `${paperSize}:${preset.key}`
  let cols = Math.max(1, Math.ceil(Math.sqrt(imageCount)))
  let rows = Math.max(1, Math.ceil(imageCount / cols))
  const paperW = orientation
    ? orientation === 'portrait' ? Math.min(baseW, baseH) : Math.max(baseW, baseH)
    : baseW
  const paperH = orientation
    ? orientation === 'portrait' ? Math.max(baseW, baseH) : Math.min(baseW, baseH)
    : baseH
  const layoutW = orientation ? Math.max(1, paperW - 80) : paperW
  const layoutH = orientation ? Math.max(1, paperH - 80) : paperH
  let sheetW = paperW
  let sheetH = paperH

  const presetMatch = gridPresets[presetKey]
  if (presetMatch) {
    const [presetCols, presetRows, forceLandscape] = presetMatch
    const presetGridW = presetCols * preset.frameW
    const presetGridH = presetRows * preset.frameH
    if (orientation && (presetGridW > layoutW || presetGridH > layoutH)) {
      cols = Math.max(1, Math.floor(layoutW / preset.frameW))
      rows = Math.max(1, Math.floor(layoutH / preset.frameH))
    } else {
      cols = presetCols
      rows = presetRows
    }
    if (!orientation) {
      if (forceLandscape) {
        sheetW = baseH
        sheetH = baseW
      } else {
        sheetW = baseW
        sheetH = baseH
      }
    }
  } else {
    const colsBySize = Math.max(1, Math.floor(layoutW / preset.frameW))
    const rowsBySize = Math.max(1, Math.floor(layoutH / preset.frameH))
    const gridW = colsBySize * preset.frameW
    const gridH = rowsBySize * preset.frameH

    if (gridW <= layoutW && gridH <= layoutH) {
      sheetW = paperW
      sheetH = paperH
      cols = colsBySize
      rows = rowsBySize
    } else if (!orientation) {
      sheetW = baseH
      sheetH = baseW
      cols = Math.max(1, Math.floor(sheetW / preset.frameW))
      rows = Math.max(1, Math.floor(sheetH / preset.frameH))
    }
  }

  const markLength = 40
  if (includeJobCard) {
    cols = Math.min(
      cols,
      Math.max(1, Math.floor((sheetW - 80 - 2 * Math.abs(offset.offsetX)) / preset.frameW)),
    )
    rows = Math.min(
      rows,
      Math.max(
        1,
        Math.floor(
          (sheetH - (2 * markLength + JOB_CARD_GAP + JOB_CARD_HEIGHT + JOB_CARD_BOTTOM_MARGIN))
          / preset.frameH,
        ),
      ),
    )
  }
  const gridW = cols * preset.frameW
  const gridH = rows * preset.frameH
  let resolvedSheetW = includeJobCard ? sheetW : Math.max(sheetW, gridW + 80)
  let resolvedSheetH = includeJobCard
    ? sheetH
    : Math.max(sheetH, gridH + 80, gridH + 80 + 2 * Math.max(0, offset.offsetY))
  if (!includeJobCard && orientation === 'portrait' && resolvedSheetW >= resolvedSheetH) {
    resolvedSheetH = resolvedSheetW + 1
  } else if (!includeJobCard && orientation === 'landscape' && resolvedSheetH >= resolvedSheetW) {
    resolvedSheetW = resolvedSheetH + 1
  }

  return {
    cols,
    rows,
    sheetW: resolvedSheetW,
    sheetH: resolvedSheetH,
    marginX: (resolvedSheetW - gridW) / 2 + offset.offsetX,
    marginY: includeJobCard
      ? Math.min(
        Math.max((resolvedSheetH - gridH) / 2 + offset.offsetY, markLength),
        resolvedSheetH - JOB_CARD_BOTTOM_MARGIN - JOB_CARD_HEIGHT - JOB_CARD_GAP - markLength - gridH,
      )
      : (resolvedSheetH - gridH) / 2 + offset.offsetY,
    markLength,
  }
}

// ---------------------------------------------------------------------------
// Colour math
// ---------------------------------------------------------------------------

const clamp01 = (value: number) => Math.min(1, Math.max(0, value))

const srgbToLinearExact = (value: number) =>
  value <= 0.04045 ? value / 12.92 : Math.pow((value + 0.055) / 1.055, 2.4)

const linearToSrgbExact = (value: number) =>
  value <= 0.0031308 ? value * 12.92 : 1.055 * Math.pow(value, 1 / 2.4) - 0.055

// Lookup tables with linear interpolation; much cheaper than Math.pow per channel per pixel.
const GAMMA_LUT_SIZE = 4096
const SRGB_TO_LINEAR_LUT = new Float32Array(GAMMA_LUT_SIZE + 1)
const LINEAR_TO_SRGB_LUT = new Float32Array(GAMMA_LUT_SIZE + 1)
for (let i = 0; i <= GAMMA_LUT_SIZE; i += 1) {
  const v = i / GAMMA_LUT_SIZE
  SRGB_TO_LINEAR_LUT[i] = srgbToLinearExact(v)
  LINEAR_TO_SRGB_LUT[i] = linearToSrgbExact(v)
}

function lookupLut(lut: Float32Array, value: number): number {
  const t = clamp01(value) * GAMMA_LUT_SIZE
  const i = Math.min(GAMMA_LUT_SIZE - 1, t | 0)
  const f = t - i
  return lut[i] + (lut[i + 1] - lut[i]) * f
}

const srgbToLinear = (value: number) => lookupLut(SRGB_TO_LINEAR_LUT, value)
const linearToSrgb = (value: number) => lookupLut(LINEAR_TO_SRGB_LUT, value)

function linearRgbToOklab(r: number, g: number, b: number, result: Float64Array) {
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b)
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b)
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b)

  result[0] = 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s
  result[1] = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s
  result[2] = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s
}

function oklabToLinearRgb(lightness: number, a: number, b: number, result: Float64Array) {
  const lRoot = lightness + 0.3963377774 * a + 0.2158037573 * b
  const mRoot = lightness - 0.1055613458 * a - 0.0638541728 * b
  const sRoot = lightness - 0.0894841775 * a - 1.291485548 * b
  const l = lRoot * lRoot * lRoot
  const m = mRoot * mRoot * mRoot
  const s = sRoot * sRoot * sRoot

  result[0] = 4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s
  result[1] = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s
  result[2] = -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s
}

// Small tolerance so floating-point round-trip error on in-gamut colours
// (e.g. pure white, or saturated colours at scale 1) doesn't trigger needless chroma reduction.
const GAMUT_EPSILON = 1e-5

function isOklabInSrgbGamut(lightness: number, a: number, b: number, result: Float64Array) {
  oklabToLinearRgb(lightness, a, b, result)
  return result[0] >= -GAMUT_EPSILON && result[0] <= 1 + GAMUT_EPSILON
    && result[1] >= -GAMUT_EPSILON && result[1] <= 1 + GAMUT_EPSILON
    && result[2] >= -GAMUT_EPSILON && result[2] <= 1 + GAMUT_EPSILON
}

let sharedBuffer: Float32Array | null = null
function getSharedBuffer(size: number): Float32Array {
  if (!sharedBuffer || sharedBuffer.length < size) {
    sharedBuffer = new Float32Array(size)
  }
  return sharedBuffer
}

let sharedConvBuffer: Float32Array | null = null
function getSharedConvBuffer(size: number): Float32Array {
  if (!sharedConvBuffer || sharedConvBuffer.length < size) {
    sharedConvBuffer = new Float32Array(size)
  }
  return sharedConvBuffer
}

// ---------------------------------------------------------------------------
// Pixel pipeline
// Order: exposure/brightness -> white balance -> contrast -> levels -> highlights
//        -> shadows -> saturation/vibrance/hue (Oklab) -> vignette -> noise reduction -> sharpen
// ---------------------------------------------------------------------------

export function applyProcessingToPixels(source: Uint8ClampedArray, width: number, height: number, settings: AdjustmentSettings) {
  const operations = buildAdjustmentOperations(settings)
  if (operations.length === 0) {
    return
  }

  const gain = settings.exposure * settings.brightness
  const hasGain = gain !== 1
  const contrast = settings.contrast
  const hasContrast = contrast !== 1

  const hasLevels = settings.levelsBlack !== 0 || settings.levelsMid !== 1 || settings.levelsWhite !== 1
  let toneLut: Float32Array | null = null
  if (hasLevels) {
    toneLut = new Float32Array(1025)
    const lower = Math.min(settings.levelsBlack, settings.levelsWhite)
    const upper = Math.max(settings.levelsBlack, settings.levelsWhite)
    const safeRange = Math.max(0.0001, upper - lower)
    const invGamma = 1 / Math.max(0.05, settings.levelsMid)
    for (let i = 0; i <= 1024; i += 1) {
      const normalized = clamp01((i / 1024 - lower) / safeRange)
      toneLut[i] = clamp01(Math.pow(normalized, invGamma))
    }
  }

  const highlightStrength = settings.highlights
  const hasHighlights = highlightStrength !== 1
  const highlightAmount = highlightStrength - 1
  const highlightIntensity = Math.abs(highlightAmount) * 0.9

  const shadowAmount = Math.max(-1, Math.min(1, settings.shadows))
  const hasShadows = shadowAmount !== 0

  const saturationAmount = Math.min(2, Math.max(0, settings.saturation))
  const vibranceAmount = Math.min(2, Math.max(0, settings.vibrance))
  const hasSat = saturationAmount !== 1 || vibranceAmount !== 1
  const hasHue = settings.hue !== 0
  const hueRadians = settings.hue * 2 * Math.PI
  const hueCos = Math.cos(hueRadians)
  const hueSin = Math.sin(hueRadians)
  const needsOklab = hasSat || hasHue

  // White balance: per-channel multipliers normalised so that a neutral grey keeps its luminance.
  const tint = settings.tint ?? 0
  const hasWhiteBalance = settings.temperature !== 0 || tint !== 0
  let wbR = 1
  let wbG = 1
  let wbB = 1
  if (hasWhiteBalance) {
    const tempAmount = settings.temperature * 0.3
    const tintAmount = tint * 0.2
    wbR = (1 + tempAmount) * (1 + tintAmount)
    wbG = 1 - tintAmount
    wbB = (1 - tempAmount) * (1 + tintAmount)
    const wbLuma = 0.299 * wbR + 0.587 * wbG + 0.114 * wbB
    const wbNorm = 1 / Math.max(1e-6, wbLuma)
    wbR *= wbNorm
    wbG *= wbNorm
    wbB *= wbNorm
  }

  const hasVignette = settings.vignette > 0
  const vignetteStrength = settings.vignette
  const cx = width / 2
  const cy = height / 2
  const maxDistance = Math.hypot(cx, cy)
  const invMaxDist = 1 / Math.max(1, maxDistance)
  const dx2 = new Float32Array(width)
  if (hasVignette) {
    for (let x = 0; x < width; x += 1) {
      const dx = x - cx
      dx2[x] = dx * dx
    }
  }

  const totalChannels = width * height * 4
  const data = getSharedBuffer(totalChannels)
  const inv255 = 1 / 255
  const labScratch = new Float64Array(3)
  const linearRgbScratch = new Float64Array(3)
  // Keep the exposure response linear below the knee, then ease highlights into the output range.
  const exposureShoulder = 0.8
  const exposureShoulderRange = 1 - exposureShoulder

  for (let y = 0; y < height; y += 1) {
    const dy = y - cy
    const dy2 = dy * dy
    const rowOffset = y * width * 4
    for (let x = 0; x < width; x += 1) {
      const index = rowOffset + (x << 2)
      let r = source[index] * inv255
      let g = source[index + 1] * inv255
      let b = source[index + 2] * inv255
      data[index + 3] = source[index + 3] * inv255

      if (hasGain) {
        const maxChannel = Math.max(r, g, b)
        let pixelGain = gain
        if (gain > 1 && maxChannel > 0) {
          const exposedMax = maxChannel * gain
          if (exposedMax > exposureShoulder) {
            const shoulderInput = (exposedMax - exposureShoulder) / exposureShoulderRange
            const rolledMax = exposureShoulder
              + exposureShoulderRange * (1 - Math.exp(-shoulderInput))
            pixelGain = Math.max(maxChannel, rolledMax) / maxChannel
          }
        }
        r = clamp01(r * pixelGain)
        g = clamp01(g * pixelGain)
        b = clamp01(b * pixelGain)
      }

      if (hasWhiteBalance) {
        r = clamp01(r * wbR)
        g = clamp01(g * wbG)
        b = clamp01(b * wbB)
      }

      if (hasContrast) {
        const luminance = 0.299 * r + 0.587 * g + 0.114 * b
        const adjustedLuminance = clamp01((luminance - 0.5) * contrast + 0.5)
        if (contrast < 1) {
          // Additive shift: continuous at black and never amplifies chroma of near-black pixels.
          const delta = adjustedLuminance - luminance
          r = clamp01(r + delta)
          g = clamp01(g + delta)
          b = clamp01(b + delta)
        } else if (luminance > 0) {
          // Multiplicative scaling preserves RGB ratios (hue/saturation) when increasing contrast.
          const maxChannel = Math.max(r, g, b)
          const contrastScale = Math.min(adjustedLuminance / luminance, 1 / maxChannel)
          r = clamp01(r * contrastScale)
          g = clamp01(g * contrastScale)
          b = clamp01(b * contrastScale)
        }
      }

      if (toneLut) {
        r = toneLut[(r * 1024 + 0.5) | 0]
        g = toneLut[(g * 1024 + 0.5) | 0]
        b = toneLut[(b * 1024 + 0.5) | 0]
      }

      if (hasHighlights) {
        const luminance = 0.299 * r + 0.587 * g + 0.114 * b
        const highlightMask = Math.max(0, (luminance - 0.5) * 2)
        if (luminance > 0 && highlightMask > 0) {
          let factor: number
          if (highlightAmount > 0) {
            // Scale channels together so the lift follows luminance without changing RGB ratios.
            const lift = highlightIntensity * highlightMask
            factor = 1 + ((1 - luminance) * lift) / luminance
          } else {
            // Monotonic recovery: new L = L - k * 0.25 * mask^2, slope at white = 1 - k (> 0 for k <= 0.9).
            const reduction = highlightIntensity * 0.25 * highlightMask * highlightMask
            factor = 1 - reduction / luminance
          }
          r = clamp01(r * factor)
          g = clamp01(g * factor)
          b = clamp01(b * factor)
        }
      }

      if (hasShadows) {
        // Positive values lift dark areas; negative values deepen them.
        // The squared shadow mask keeps midtones and highlights mostly unchanged.
        const luminance = 0.299 * r + 0.587 * g + 0.114 * b
        const shadowMask = (1 - luminance) * (1 - luminance)
        if (shadowAmount > 0) {
          // Additive lift that fades to zero at pure black (keeps the black point, no haze) and
          // peaks in the deep shadows. Continuous, monotonic, and no colour blow-up near black.
          const rampT = Math.min(1, luminance / 0.15)
          const rampIn = rampT * rampT * (3 - 2 * rampT)
          const lift = shadowAmount * 0.5 * shadowMask * rampIn
          r = clamp01(r + lift)
          g = clamp01(g + lift)
          b = clamp01(b + lift)

          const liftedLuminance = 0.299 * r + 0.587 * g + 0.114 * b
          const chromaScale = 1 - shadowAmount * shadowMask * 0.5
          r = clamp01(liftedLuminance + (r - liftedLuminance) * chromaScale)
          g = clamp01(liftedLuminance + (g - liftedLuminance) * chromaScale)
          b = clamp01(liftedLuminance + (b - liftedLuminance) * chromaScale)
        } else {
          const factor = 1 + shadowAmount * 0.8 * shadowMask
          r = clamp01(r * factor)
          g = clamp01(g * factor)
          b = clamp01(b * factor)
        }
      }

      if (needsOklab) {
        linearRgbToOklab(srgbToLinear(r), srgbToLinear(g), srgbToLinear(b), labScratch)
        const lightness = labScratch[0]
        const a = labScratch[1]
        const labB = labScratch[2]
        const chroma = Math.hypot(a, labB)

        if (chroma > 1e-8) {
          const vibranceWeight = clamp01(1 - chroma / 0.25)
          const vibranceInfluence = 0.5 * vibranceWeight * Math.min(1, saturationAmount)
          const chromaScale = hasSat
            ? Math.max(0, saturationAmount + (vibranceAmount - 1) * vibranceInfluence)
            : 1
          let adjustedA = a * chromaScale
          let adjustedB = labB * chromaScale

          if (hasHue) {
            // Rotate in the Oklab a/b plane: shifts hue while keeping perceived lightness.
            const rotatedA = adjustedA * hueCos - adjustedB * hueSin
            const rotatedB = adjustedA * hueSin + adjustedB * hueCos
            adjustedA = rotatedA
            adjustedB = rotatedB
          }

          if (!isOklabInSrgbGamut(lightness, adjustedA, adjustedB, linearRgbScratch)) {
            let inGamut = 0
            let outOfGamut = 1
            for (let iteration = 0; iteration < 12; iteration += 1) {
              const candidate = (inGamut + outOfGamut) / 2
              if (isOklabInSrgbGamut(lightness, adjustedA * candidate, adjustedB * candidate, linearRgbScratch)) {
                inGamut = candidate
              } else {
                outOfGamut = candidate
              }
            }
            adjustedA *= inGamut
            adjustedB *= inGamut
          }

          oklabToLinearRgb(lightness, adjustedA, adjustedB, linearRgbScratch)
          r = clamp01(linearToSrgb(linearRgbScratch[0]))
          g = clamp01(linearToSrgb(linearRgbScratch[1]))
          b = clamp01(linearToSrgb(linearRgbScratch[2]))
        }
      }

      if (hasVignette) {
        // Quadratic falloff: flat near the centre, darkening toward the corners.
        const dist = Math.sqrt(dx2[x] + dy2) * invMaxDist
        const vig = clamp01(1 - vignetteStrength * dist * dist)
        r *= vig
        g *= vig
        b *= vig
      }

      data[index] = r
      data[index + 1] = g
      data[index + 2] = b
    }
  }

  if (settings.noiseReduction > 0) {
    const temp = getSharedConvBuffer(totalChannels)
    temp.set(data.subarray(0, totalChannels))
    const strength = clamp01(settings.noiseReduction / 2)
    const invStrength = 1 - strength
    const invSamples = 1 / 9

    for (let y = 1; y < height - 1; y += 1) {
      const rowOffset = y * width * 4
      for (let x = 1; x < width - 1; x += 1) {
        const index = rowOffset + (x << 2)
        let sumR = 0
        let sumG = 0
        let sumB = 0

        for (let yy = y - 1; yy <= y + 1; yy += 1) {
          const nRow = yy * width * 4
          for (let xx = x - 1; xx <= x + 1; xx += 1) {
            const nIndex = nRow + (xx << 2)
            sumR += temp[nIndex]
            sumG += temp[nIndex + 1]
            sumB += temp[nIndex + 2]
          }
        }

        data[index] = clamp01(temp[index] * invStrength + sumR * invSamples * strength)
        data[index + 1] = clamp01(temp[index + 1] * invStrength + sumG * invSamples * strength)
        data[index + 2] = clamp01(temp[index + 2] * invStrength + sumB * invSamples * strength)
      }
    }
  }

  if (settings.sharpen > 0) {
    const temp = getSharedConvBuffer(totalChannels)
    temp.set(data.subarray(0, totalChannels))
    const amount = settings.sharpen
    const invSamples = 1 / 9

    for (let y = 1; y < height - 1; y += 1) {
      const rowOffset = y * width * 4
      for (let x = 1; x < width - 1; x += 1) {
        const index = rowOffset + (x << 2)
        let sumR = 0
        let sumG = 0
        let sumB = 0

        for (let yy = y - 1; yy <= y + 1; yy += 1) {
          const nRow = yy * width * 4
          for (let xx = x - 1; xx <= x + 1; xx += 1) {
            const nIndex = nRow + (xx << 2)
            sumR += temp[nIndex]
            sumG += temp[nIndex + 1]
            sumB += temp[nIndex + 2]
          }
        }

        const baseR = temp[index]
        const baseG = temp[index + 1]
        const baseB = temp[index + 2]

        data[index] = clamp01(baseR + (baseR - sumR * invSamples) * amount)
        data[index + 1] = clamp01(baseG + (baseG - sumG * invSamples) * amount)
        data[index + 2] = clamp01(baseB + (baseB - sumB * invSamples) * amount)
      }
    }
  }

  for (let index = 0; index < totalChannels; index += 4) {
    source[index] = (data[index] * 255 + 0.5) | 0
    source[index + 1] = (data[index + 1] * 255 + 0.5) | 0
    source[index + 2] = (data[index + 2] * 255 + 0.5) | 0
  }
}

// ---------------------------------------------------------------------------
// Canvas helpers
// ---------------------------------------------------------------------------

type CanvasSource = HTMLImageElement | HTMLCanvasElement

function getSourceSize(image: CanvasSource): { width: number; height: number } {
  return 'naturalWidth' in image
    ? { width: image.naturalWidth, height: image.naturalHeight }
    : { width: image.width, height: image.height }
}

function processCanvasInPlace(canvas: HTMLCanvasElement, settings: AdjustmentSettings): HTMLCanvasElement {
  if (buildAdjustmentOperations(settings).length === 0) {
    return canvas
  }
  const context = canvas.getContext('2d')
  if (!context) {
    throw new Error('Canvas 2D context is not available.')
  }
  const imageData = context.getImageData(0, 0, canvas.width, canvas.height)
  applyProcessingToPixels(imageData.data, canvas.width, canvas.height, settings)
  context.putImageData(imageData, 0, 0)
  return canvas
}

export async function renderProcessedImage(
  image: HTMLImageElement | HTMLCanvasElement,
  settings: AdjustmentSettings,
): Promise<HTMLCanvasElement> {
  const { width, height } = getSourceSize(image)

  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height

  const context = canvas.getContext('2d')
  if (!context) {
    throw new Error('Canvas 2D context is not available.')
  }

  context.drawImage(image, 0, 0)
  return processCanvasInPlace(canvas, settings)
}

/**
 * Crops a region of `source` and resamples it to dw x dh. Large reductions are done in
 * successive halvings so the browser's bilinear filter doesn't alias.
 */
function resampleRegion(
  source: CanvasSource,
  sx: number,
  sy: number,
  sw: number,
  sh: number,
  dw: number,
  dh: number,
): HTMLCanvasElement {
  const targetW = Math.max(1, Math.round(dw))
  const targetH = Math.max(1, Math.round(dh))

  let current: CanvasSource = source
  let cx = sx
  let cy = sy
  let cw = sw
  let ch = sh
  let owned: HTMLCanvasElement | null = null

  while (cw / 2 >= targetW && ch / 2 >= targetH) {
    const nextW = Math.max(targetW, Math.ceil(cw / 2))
    const nextH = Math.max(targetH, Math.ceil(ch / 2))
    const step = document.createElement('canvas')
    step.width = nextW
    step.height = nextH
    const stepContext = step.getContext('2d')
    if (!stepContext) {
      throw new Error('Unable to initialize a resampling canvas.')
    }
    stepContext.imageSmoothingEnabled = true
    stepContext.imageSmoothingQuality = 'high'
    stepContext.drawImage(current, cx, cy, cw, ch, 0, 0, nextW, nextH)
    if (owned) {
      owned.width = 0
      owned.height = 0
    }
    owned = step
    current = step
    cx = 0
    cy = 0
    cw = nextW
    ch = nextH
  }

  const result = document.createElement('canvas')
  result.width = targetW
  result.height = targetH
  const context = result.getContext('2d')
  if (!context) {
    throw new Error('Unable to initialize a resampling canvas.')
  }
  context.imageSmoothingEnabled = true
  context.imageSmoothingQuality = 'high'
  context.drawImage(current, cx, cy, cw, ch, 0, 0, targetW, targetH)
  if (owned) {
    owned.width = 0
    owned.height = 0
  }
  return result
}

function rotateCanvas90(source: CanvasSource, direction: 1 | -1): HTMLCanvasElement {
  const { width, height } = getSourceSize(source)
  const rotated = document.createElement('canvas')
  rotated.width = direction === 1 ? height : width
  rotated.height = direction === 1 ? width : height

  const context = rotated.getContext('2d')
  if (!context) {
    throw new Error('Unable to initialize the rotation canvas.')
  }

  context.translate(rotated.width / 2, rotated.height / 2)
  context.rotate((direction * 90 * Math.PI) / 180)
  context.drawImage(source, -width / 2, -height / 2)

  return rotated
}

const BLUR_RADIUS = 20
// Draw the blurred backdrop larger than the photo window so blur edges never fade inward.
const BLUR_BLEED = BLUR_RADIUS * 3

export async function renderPolaroidCard(
  sourceImage: HTMLImageElement | HTMLCanvasElement,
  presetKey: PresetKey,
  settings: AdjustmentSettings,
  autoRotate = false,
): Promise<HTMLCanvasElement> {
  const preset = PRESETS[presetKey]

  const raw = getSourceSize(sourceImage)
  const imageIsLandscape = raw.width >= raw.height
  const cardIsLandscape = preset.frameW >= preset.frameH
  const shouldRotate = autoRotate && imageIsLandscape !== cardIsLandscape

  const oriented: CanvasSource = shouldRotate
    ? rotateCanvas90(sourceImage, imageIsLandscape ? 1 : -1)
    : sourceImage
  const { width: srcW, height: srcH } = getSourceSize(oriented)

  const cardCanvas = document.createElement('canvas')
  cardCanvas.width = preset.frameW
  cardCanvas.height = preset.frameH

  const context = cardCanvas.getContext('2d')
  if (!context) {
    throw new Error('Unable to initialize the Polaroid card canvas.')
  }

  context.clearRect(0, 0, preset.frameW, preset.frameH)

  // Scale needed for the image to cover the photo window. Never upsample before processing:
  // adjustments (especially sharpen / noise reduction) should run at, or below, print resolution.
  const coverScale = Math.max(preset.photoW / srcW, preset.photoH / srcH)
  const workScale = Math.min(1, coverScale)

  if (settings.fillBlur) {
    const work = processCanvasInPlace(
      resampleRegion(oriented, 0, 0, srcW, srcH, srcW * workScale, srcH * workScale),
      settings,
    )

    // Blurred backdrop, clipped to the photo window so the white border stays clean.
    const bleedW = preset.photoW + 2 * BLUR_BLEED
    const bleedH = preset.photoH + 2 * BLUR_BLEED
    const bgScale = Math.max(bleedW / work.width, bleedH / work.height)
    const bgW = work.width * bgScale
    const bgH = work.height * bgScale
    context.save()
    context.beginPath()
    context.rect(preset.offsetX, preset.offsetY, preset.photoW, preset.photoH)
    context.clip()
    context.filter = `blur(${BLUR_RADIUS}px)`
    context.drawImage(
      work,
      0,
      0,
      work.width,
      work.height,
      preset.offsetX + preset.photoW / 2 - bgW / 2,
      preset.offsetY + preset.photoH / 2 - bgH / 2,
      bgW,
      bgH,
    )
    context.restore()

    // Full image, contained (letterboxed) over the blur.
    const fit = fitImageToFrame(srcW, srcH, preset)
    context.drawImage(work, 0, 0, work.width, work.height, fit.offsetX, fit.offsetY, fit.width, fit.height)

    work.width = 0
    work.height = 0
  } else {
    // Cover-crop: preserve aspect ratio, centre-crop the overflow.
    const cropW = preset.photoW / coverScale
    const cropH = preset.photoH / coverScale
    const cropX = (srcW - cropW) / 2
    const cropY = (srcH - cropH) / 2

    const work = processCanvasInPlace(
      resampleRegion(oriented, cropX, cropY, cropW, cropH, cropW * workScale, cropH * workScale),
      settings,
    )

    context.save()
    context.beginPath()
    context.rect(preset.offsetX, preset.offsetY, preset.photoW, preset.photoH)
    context.clip()
    context.drawImage(
      work,
      0,
      0,
      work.width,
      work.height,
      preset.offsetX,
      preset.offsetY,
      preset.photoW,
      preset.photoH,
    )
    context.restore()

    work.width = 0
    work.height = 0
  }

  if (shouldRotate && 'width' in oriented) {
    const rotatedCanvas = oriented as HTMLCanvasElement
    rotatedCanvas.width = 0
    rotatedCanvas.height = 0
  }

  return cardCanvas
}

export async function renderSheet(
  sourceImages: (HTMLImageElement | HTMLCanvasElement)[],
  presetKey: PresetKey,
  settings: AdjustmentSettings,
  paperSize: PaperSizeKey = 'A4',
  autoRotate = false,
  offset: GridOffset = { offsetX: 0, offsetY: 0 },
  orientation?: ExportOrientation,
  processedAt?: Date,
  fillOrder: ExportFillOrder = 'columns-first',
  includeJobCard = processedAt !== undefined,
  receivedAt: Array<number | undefined> = [],
  customerPhoneNumber = '',
): Promise<HTMLCanvasElement> {
  const preset = PRESETS[presetKey]
  const layout = buildSheetLayout(preset, sourceImages.length || 1, paperSize, offset, orientation, includeJobCard)
  const sheetCanvas = document.createElement('canvas')
  sheetCanvas.width = Math.round(layout.sheetW)
  sheetCanvas.height = Math.round(layout.sheetH)

  const context = sheetCanvas.getContext('2d')
  if (!context) {
    throw new Error('Unable to initialize the export sheet canvas.')
  }

  context.clearRect(0, 0, sheetCanvas.width, sheetCanvas.height)
  context.fillStyle = '#ffffff'
  context.fillRect(0, 0, sheetCanvas.width, sheetCanvas.height)

  const { cols: usedCols, rows: usedRows } = getSheetGridDimensions(sourceImages.length, layout, fillOrder)

  for (let index = 0; index < sourceImages.length; index += 1) {
    const { col, row } = getSheetCell(index, { cols: usedCols, rows: usedRows }, fillOrder)
    const x = layout.marginX + col * preset.frameW
    const y = layout.marginY + row * preset.frameH
    const card = await renderPolaroidCard(sourceImages[index], presetKey, settings, autoRotate)
    context.drawImage(card, x, y)
    card.width = 0
    card.height = 0
  }

  const gridW = usedCols * preset.frameW
  const gridH = usedRows * preset.frameH
  context.strokeStyle = '#000000'
  context.lineWidth = 2

  for (let i = 0; i <= usedCols; i += 1) {
    const x = layout.marginX + i * preset.frameW
    context.beginPath()
    context.moveTo(x, layout.marginY - layout.markLength)
    context.lineTo(x, layout.marginY)
    context.moveTo(x, layout.marginY + gridH)
    context.lineTo(x, layout.marginY + gridH + layout.markLength)
    context.stroke()
  }

  for (let i = 0; i <= usedRows; i += 1) {
    const y = layout.marginY + i * preset.frameH
    context.beginPath()
    context.moveTo(layout.marginX - layout.markLength, y)
    context.lineTo(layout.marginX, y)
    context.moveTo(layout.marginX + gridW, y)
    context.lineTo(layout.marginX + gridW + layout.markLength, y)
    context.stroke()
  }

  if (includeJobCard && processedAt) {
    await drawExportJobCard(context, presetKey, layout, processedAt, receivedAt, customerPhoneNumber)
  }

  return sheetCanvas
}