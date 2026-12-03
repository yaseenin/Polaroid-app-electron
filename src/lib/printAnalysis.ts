import { applyProcessingToPixels, type AdjustmentSettings } from '../engine/polaroidEngine'
import { clamp } from './canvasUtils'

/**
 * Prints come out darker and flatter than an RGB display, so auto-correction should never darken
 * a photo much. Exposure is allowed to go slightly below 1 for genuinely bright images, and up to
 * MAX_EXPOSURE for dark ones, limited by a clipping budget rather than by "no pixel may touch 255".
 */
const PRINT_SHARPEN = 0.35
const PRINT_BASE_BRIGHTNESS = 1.06
const MIN_EXPOSURE = 0.85
const MAX_EXPOSURE = 1.8
/** Extra fraction of pixels allowed to clip beyond what the source already clips. */
const EXTRA_CLIP_BUDGET = 0.01
/** A pixel counts as clipped when its brightest channel is at or above this (0-255). */
const CLIP_LEVEL = 253

/**
 * Analyzes a photo and returns adjustment settings tuned for printing.
 * Follows the engine's processing order: gain (exposure * brightness) -> white balance -> contrast
 * -> levels -> highlights -> shadows -> saturation.
 */
export function analyzeForPrint(image: HTMLImageElement, base: AdjustmentSettings): AdjustmentSettings {
  const scale = Math.min(1, 256 / image.naturalWidth, 256 / image.naturalHeight)
  const canvas = document.createElement('canvas')
  canvas.width = Math.max(1, Math.round(image.naturalWidth * scale))
  canvas.height = Math.max(1, Math.round(image.naturalHeight * scale))
  const context = canvas.getContext('2d', { willReadFrequently: true })
  if (!context) throw new Error('Unable to analyze the selected image.')
  context.drawImage(image, 0, 0, canvas.width, canvas.height)
  const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data

  const bins = new Array(256).fill(0)
  let count = 0
  let clippedCount = 0
  let satSum = 0
  let saturationCount = 0
  let neutralCount = 0
  let nr = 0
  let ng = 0
  let nb = 0

  for (let i = 0; i < pixels.length; i += 4) {
    if (pixels[i + 3] < 8) continue
    const r = pixels[i] / 255
    const g = pixels[i + 1] / 255
    const b = pixels[i + 2] / 255
    const lum = 0.299 * r + 0.587 * g + 0.114 * b
    const max = Math.max(r, g, b)
    const min = Math.min(r, g, b)
    bins[Math.min(255, Math.round(lum * 255))]++
    count++
    if (Math.max(pixels[i], pixels[i + 1], pixels[i + 2]) >= CLIP_LEVEL) clippedCount++
    if (lum > 0.1 && lum < 0.9) {
      satSum += max > 0.05 ? (max - min) / max : 0
      saturationCount++
    }
    // White balance only from truly near-gray midtones, so skin or colored scenes aren't "corrected".
    if (lum > 0.12 && lum < 0.88 && max - min < 0.12) {
      nr += r
      ng += g
      nb += b
      neutralCount++
    }
  }
  if (count === 0) {
    throw new Error('The selected image contains no visible pixels.')
  }

  const percentile = (histogram: number[], p: number, sampleCount: number) => {
    let sum = 0
    for (let i = 0; i < 256; i++) {
      sum += histogram[i]
      if (sum >= p * sampleCount) return i / 255
    }
    return 1
  }
  const pct = (p: number) => percentile(bins, p, count)
  const p1 = pct(0.01)
  const p5 = pct(0.05)
  const p10 = pct(0.1)
  const median = pct(0.5)
  const p95 = pct(0.95)
  const p99 = pct(0.99)
  const sourceClippedFraction = clippedCount / count

  // 1. Exposure & Brightness. Retain most of the image's original key, moving it gently toward mid-gray.
  const targetMedian = clamp(0.5 + (median - 0.5) * 0.65, 0.18, 0.72)
  const brightness = clamp(PRINT_BASE_BRIGHTNESS, 0.5, 2)

  // 2. Contrast, based on the source tonal spread.
  const spread = p95 - p5
  const contrast = spread < 0.45 ? 1.14 : spread < 0.6 ? 1.07 : spread > 0.9 ? 0.95 : 1.02

  // 3. Levels. Use the source black percentile; the engine applies this after gain and contrast.
  const levelsBlack = clamp(p1 * 0.6, 0, 0.04)

  // 4-5. Highlight protection, and a gentle shadow lift only when the source really needs it.
  //      (A strong lift on a night scene just turns the blacks into gray haze.)
  const shadows = p10 < 0.2 ? clamp((0.2 - p10) * 1.2, 0.05, 0.3) : 0
  const highlights = p99 > 0.98 ? 0.88 : p95 > 0.9 ? 0.94 : 1

  // 6. Saturation.
  const meanSat = saturationCount > 0 ? satSum / saturationCount : 0
  const saturation = saturationCount === 0 ? 1 : meanSat < 0.12 ? 1.08 : meanSat < 0.22 ? 1.04 : 1

  // 7. White balance: only a gentle nudge. Near-neutral pixels in a scene lit by warm or coloured light
  //    are usually lit that way, so a full gray-world correction removes the mood and cools skin tones.
  let temperature = 0
  let tint = 0
  if (neutralCount > count * 0.05) {
    const r = nr / neutralCount
    const g = ng / neutralCount
    const b = nb / neutralCount
    const fullTemperature = (b - r) / (0.3 * Math.max(0.05, r + b))
    if (Math.abs(fullTemperature) > 0.05) {
      temperature = clamp(fullTemperature * 0.35, -0.08, 0.08)
    }

    const correctedRed = r * (1 + 0.3 * temperature)
    const correctedBlue = b * (1 - 0.3 * temperature)
    const magentaAverage = (correctedRed + correctedBlue) / 2
    const fullTint = (g - magentaAverage) / (0.2 * Math.max(0.05, g + magentaAverage))
    if (Math.abs(fullTint) > 0.05) tint = clamp(fullTint * 0.35, -0.06, 0.06)
  }

  const settingsForExposure = (exposure: number, sharpen = PRINT_SHARPEN): AdjustmentSettings => ({
    ...base,
    exposure,
    brightness,
    contrast,
    levelsBlack,
    levelsMid: 1,
    levelsWhite: 1,
    highlights,
    shadows,
    temperature,
    tint,
    vibrance: 1,
    saturation,
    hue: 0,
    sharpen,
    noiseReduction: 0,
    vignette: 0,
  })

  // Simulate without sharpening: sharpen overshoots on bright edges and would count as "clipping",
  // which previously pushed exposure down on any scene containing lights or signs.
  const simulate = (exposure: number) => {
    const processed = new Uint8ClampedArray(pixels)
    applyProcessingToPixels(processed, canvas.width, canvas.height, settingsForExposure(exposure, 0))

    const outputLuminanceBins = new Array(256).fill(0)
    let outputCount = 0
    let outputClipped = 0

    for (let i = 0; i < processed.length; i += 4) {
      if (processed[i + 3] < 8) continue
      const r = processed[i] / 255
      const g = processed[i + 1] / 255
      const b = processed[i + 2] / 255
      const luminance = 0.299 * r + 0.587 * g + 0.114 * b
      outputLuminanceBins[Math.min(255, Math.round(luminance * 255))]++
      if (Math.max(processed[i], processed[i + 1], processed[i + 2]) >= CLIP_LEVEL) outputClipped++
      outputCount++
    }

    return {
      median: percentile(outputLuminanceBins, 0.5, outputCount),
      clippedFraction: outputCount > 0 ? outputClipped / outputCount : 0,
    }
  }

  // Find the strongest exposure that keeps the median at or below the target and stays within the
  // clipping budget (what the source already clips, plus a small extra allowance).
  const allowedClippedFraction = sourceClippedFraction + EXTRA_CLIP_BUDGET
  let lowExposure = MIN_EXPOSURE
  let highExposure = MAX_EXPOSURE
  let selectedExposure = lowExposure
  for (let iteration = 0; iteration < 12; iteration++) {
    const candidate = (lowExposure + highExposure) / 2
    const result = simulate(candidate)
    if (result.median <= targetMedian && result.clippedFraction <= allowedClippedFraction) {
      selectedExposure = candidate
      lowExposure = candidate
    } else {
      highExposure = candidate
    }
  }

  return settingsForExposure(selectedExposure)
}