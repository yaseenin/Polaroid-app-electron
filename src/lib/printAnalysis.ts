import { applyProcessingToPixels, type AdjustmentSettings } from '../engine/polaroidEngine'
import { clamp } from './canvasUtils'

/** Prints come out substantially darker, flatter, and with dot gain in the shadows compared to an RGB display.
 * Target median is set to 0.58 (brightened midtones) and a baseline brightness lift is included. */
const PRINT_SHARPEN = 0.35
const PRINT_BASE_BRIGHTNESS = 1.06

/**
 * Analyzes a photo and returns adjustment settings tuned for printing.
 * Follows the engine's processing order: gain (exposure * brightness) -> contrast -> levels
 * -> highlights -> shadows -> saturation -> white balance.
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
  const redBins = new Array(256).fill(0)
  const greenBins = new Array(256).fill(0)
  const blueBins = new Array(256).fill(0)
  let count = 0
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
    redBins[pixels[i]]++
    greenBins[pixels[i + 1]]++
    blueBins[pixels[i + 2]]++
    count++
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
  // ... rest of the function remains the same ...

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
  const p99Channel = Math.max(
    percentile(redBins, 0.99, count),
    percentile(greenBins, 0.99, count),
    percentile(blueBins, 0.99, count),
  )

  // 1. Exposure & Brightness. Retain most of the image's original key, moving it gently toward mid-gray.
  const targetMedian = clamp(0.5 + (median - 0.5) * 0.65, 0.18, 0.72)
  const clipLimit = 1.15 / Math.max(0.25, p99Channel)
  const maximumExposure = clamp(clipLimit, 0.5, 2)
  const brightness = clamp(PRINT_BASE_BRIGHTNESS, 0.5, 2)

  // 2. Contrast. Keep the existing contrast response based on the source tonal spread.
  const spread = p95 - p5
  const contrast = spread < 0.45 ? 1.14 : spread < 0.6 ? 1.07 : spread > 0.9 ? 0.95 : 1.02

  // 3. Levels. Use the source black percentile; the engine applies this after gain and contrast.
  const levelsBlack = clamp(p1 * 0.6, 0, 0.04)

  // 4-5. Keep highlight protection and apply shadow lift only when the source needs it.
  const shadows = p10 < 0.28 ? clamp(Math.max(0.12, (0.28 - p10) * 1.9), 0.08, 0.55) : 0
  const highlights = p99 > 0.98 ? 0.88 : p95 > 0.9 ? 0.94 : 1

  // 6. Saturation.
  const meanSat = saturationCount > 0 ? satSum / saturationCount : 0
  const saturation = saturationCount === 0 ? 1 : meanSat < 0.12 ? 1.08 : meanSat < 0.22 ? 1.04 : 1

  // 6. White balance: correct blue-yellow, then green-magenta using the engine's channel gains.
  let temperature = 0
  let tint = 0
  if (neutralCount > count * 0.03) {
    const r = nr / neutralCount
    const g = ng / neutralCount
    const b = nb / neutralCount
    const fullTemperature = (b - r) / (0.3 * Math.max(0.05, r + b))
    if (Math.abs(fullTemperature) > 0.03) {
      temperature = clamp(fullTemperature * 0.6, -0.2, 0.2)
    }

    const correctedRed = r * (1 + 0.3 * temperature)
    const correctedBlue = b * (1 - 0.3 * temperature)
    const magentaAverage = (correctedRed + correctedBlue) / 2
    const fullTint = (g - magentaAverage) / (0.2 * Math.max(0.05, g + magentaAverage))
    if (Math.abs(fullTint) > 0.03) tint = clamp(fullTint * 0.6, -0.2, 0.2)
  }

  const settingsForExposure = (exposure: number): AdjustmentSettings => ({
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
    sharpen: PRINT_SHARPEN,
    noiseReduction: 0,
    vignette: 0,
  })

  const simulate = (exposure: number) => {
    const processed = new Uint8ClampedArray(pixels)
    applyProcessingToPixels(processed, canvas.width, canvas.height, settingsForExposure(exposure))

    const outputLuminanceBins = new Array(256).fill(0)
    const outputRedBins = new Array(256).fill(0)
    const outputGreenBins = new Array(256).fill(0)
    const outputBlueBins = new Array(256).fill(0)
    let outputCount = 0

    for (let i = 0; i < processed.length; i += 4) {
      if (processed[i + 3] < 8) continue
      const r = processed[i] / 255
      const g = processed[i + 1] / 255
      const b = processed[i + 2] / 255
      const luminance = 0.299 * r + 0.587 * g + 0.114 * b
      outputLuminanceBins[Math.min(255, Math.round(luminance * 255))]++
      outputRedBins[processed[i]]++
      outputGreenBins[processed[i + 1]]++
      outputBlueBins[processed[i + 2]]++
      outputCount++
    }

    return {
      median: percentile(outputLuminanceBins, 0.5, outputCount),
      p99Channel: Math.max(
        percentile(outputRedBins, 0.99, outputCount),
        percentile(outputGreenBins, 0.99, outputCount),
        percentile(outputBlueBins, 0.99, outputCount),
      ),
    }
  }

  let lowExposure = Math.min(0.5, maximumExposure)
  let highExposure = maximumExposure
  let selectedExposure = lowExposure
  const maxOutputP99Channel = 254 / 255
  for (let iteration = 0; iteration < 12; iteration++) {
    const candidate = (lowExposure + highExposure) / 2
    const result = simulate(candidate)
    if (result.median <= targetMedian && result.p99Channel <= maxOutputP99Channel) {
      selectedExposure = candidate
      lowExposure = candidate
    } else {
      highExposure = candidate
    }
  }

  return settingsForExposure(selectedExposure)
}
