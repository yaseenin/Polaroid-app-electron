import { FilesetResolver, ImageSegmenter } from '@mediapipe/tasks-vision'

let segmenterPromise: Promise<ImageSegmenter> | null = null

async function getSegmenter(): Promise<ImageSegmenter> {
  if (!segmenterPromise) {
    segmenterPromise = (async () => {
      const wasmRoot = new URL('mediapipe/wasm/', window.location.href).toString()
      const modelUrl = new URL('mediapipe/models/selfie_segmenter.tflite', window.location.href).toString()
      const [fileset, response] = await Promise.all([
        FilesetResolver.forVisionTasks(wasmRoot),
        fetch(modelUrl),
      ])
      if (!response.ok) throw new Error('The background-removal model could not be loaded.')
      const model = new Uint8Array(await response.arrayBuffer())
      return ImageSegmenter.createFromOptions(fileset, {
        baseOptions: { modelAssetBuffer: model, delegate: 'CPU' },
        runningMode: 'IMAGE',
        outputCategoryMask: false,
        outputConfidenceMasks: true,
      })
    })().catch(error => {
      segmenterPromise = null
      throw error
    })
  }
  return segmenterPromise
}

export async function createPersonMask(image: HTMLImageElement): Promise<HTMLCanvasElement> {
  const segmenter = await getSegmenter()
  const result = segmenter.segment(image)
  try {
    const personMask = result.confidenceMasks?.[0]
    if (!personMask) throw new Error('The segmentation model did not return a person mask.')
    const values = personMask.getAsFloat32Array()
    const maskCanvas = document.createElement('canvas')
    maskCanvas.width = personMask.width
    maskCanvas.height = personMask.height
    const context = maskCanvas.getContext('2d')
    if (!context) throw new Error('Unable to prepare the background mask.')
    const pixels = new ImageData(maskCanvas.width, maskCanvas.height)
    for (let i = 0; i < values.length; i++) {
      const alpha = Math.max(0, Math.min(255, Math.round(values[i] * 255)))
      const offset = i * 4
      pixels.data[offset] = 255
      pixels.data[offset + 1] = 255
      pixels.data[offset + 2] = 255
      pixels.data[offset + 3] = alpha
    }
    context.putImageData(pixels, 0, 0)
    const output = document.createElement('canvas')
    output.width = image.naturalWidth
    output.height = image.naturalHeight
    const outputContext = output.getContext('2d')
    if (!outputContext) throw new Error('Unable to scale the background mask to the source photo.')
    outputContext.imageSmoothingEnabled = true
    outputContext.imageSmoothingQuality = 'high'
    outputContext.drawImage(maskCanvas, 0, 0, output.width, output.height)
    return output
  } finally {
    result.close()
  }
}

export function eraseConnectedColorFromMask(
  image: HTMLImageElement,
  mask: HTMLCanvasElement,
  x: number,
  y: number,
  tolerance: number,
): number {
  const width = image.naturalWidth
  const height = image.naturalHeight
  if (mask.width !== width || mask.height !== height) {
    throw new Error('The background mask does not match the source photo.')
  }

  const scale = Math.min(1, 1600 / Math.max(width, height))
  const sampleWidth = Math.max(1, Math.round(width * scale))
  const sampleHeight = Math.max(1, Math.round(height * scale))
  const sourceCanvas = document.createElement('canvas')
  const regionCanvas = document.createElement('canvas')
  sourceCanvas.width = sampleWidth
  sourceCanvas.height = sampleHeight
  regionCanvas.width = sampleWidth
  regionCanvas.height = sampleHeight
  try {
    const sourceContext = sourceCanvas.getContext('2d', { willReadFrequently: true })
    const regionContext = regionCanvas.getContext('2d')
    const maskContext = mask.getContext('2d')
    if (!sourceContext || !regionContext || !maskContext) {
      throw new Error('Unable to prepare the color-fill mask.')
    }

    sourceContext.drawImage(image, 0, 0, sampleWidth, sampleHeight)
    const sourcePixels = sourceContext.getImageData(0, 0, sampleWidth, sampleHeight).data
    const regionPixels = regionContext.createImageData(sampleWidth, sampleHeight)
    const pixelCount = sampleWidth * sampleHeight
    const visited = new Uint8Array(pixelCount)
    const queue = new Uint32Array(pixelCount)
    const seedX = Math.max(0, Math.min(sampleWidth - 1, Math.floor(x / width * sampleWidth)))
    const seedY = Math.max(0, Math.min(sampleHeight - 1, Math.floor(y / height * sampleHeight)))
    const seedOffset = (seedY * sampleWidth + seedX) * 4
    const seedRed = sourcePixels[seedOffset]
    const seedGreen = sourcePixels[seedOffset + 1]
    const seedBlue = sourcePixels[seedOffset + 2]
    const maxDistance = Math.max(0, Math.min(255, tolerance))
    const maxDistanceSquared = maxDistance * maxDistance * 3
    let readIndex = 0
    let writeIndex = 0

    const enqueueIfSimilar = (index: number) => {
      if (visited[index] !== 0) return
      visited[index] = 2
      const offset = index * 4
      const redDifference = sourcePixels[offset] - seedRed
      const greenDifference = sourcePixels[offset + 1] - seedGreen
      const blueDifference = sourcePixels[offset + 2] - seedBlue
      if (
        redDifference * redDifference
        + greenDifference * greenDifference
        + blueDifference * blueDifference <= maxDistanceSquared
      ) {
        visited[index] = 1
        queue[writeIndex++] = index
      }
    }

    const seedIndex = seedY * sampleWidth + seedX
    visited[seedIndex] = 1
    queue[writeIndex++] = seedIndex
    while (readIndex < writeIndex) {
      const index = queue[readIndex++]
      const pixelX = index % sampleWidth
      const pixelY = Math.floor(index / sampleWidth)
      if (pixelX > 0) enqueueIfSimilar(index - 1)
      if (pixelX + 1 < sampleWidth) enqueueIfSimilar(index + 1)
      if (pixelY > 0) enqueueIfSimilar(index - sampleWidth)
      if (pixelY + 1 < sampleHeight) enqueueIfSimilar(index + sampleWidth)
    }

    let matchedPixels = 0
    for (let index = 0; index < pixelCount; index++) {
      if (visited[index] !== 1) continue
      const offset = index * 4
      regionPixels.data[offset] = 255
      regionPixels.data[offset + 1] = 255
      regionPixels.data[offset + 2] = 255
      regionPixels.data[offset + 3] = 255
      matchedPixels++
    }
    regionContext.putImageData(regionPixels, 0, 0)
    maskContext.save()
    maskContext.globalCompositeOperation = 'destination-out'
    maskContext.imageSmoothingEnabled = true
    maskContext.drawImage(regionCanvas, 0, 0, width, height)
    maskContext.restore()
    return matchedPixels
  } finally {
    sourceCanvas.width = 0
    sourceCanvas.height = 0
    regionCanvas.width = 0
    regionCanvas.height = 0
  }
}

function contractMask(mask: HTMLCanvasElement, radius: number): void {
  const context = mask.getContext('2d', { willReadFrequently: true })
  if (!context) throw new Error('Unable to contract the background mask.')
  const width = mask.width
  const height = mask.height
  const pixels = context.getImageData(0, 0, width, height)
  const horizontal = new Uint8Array(width * height)
  const queue = new Int32Array(Math.max(width, height))

  for (let y = 0; y < height; y++) {
    const rowOffset = y * width
    let head = 0
    let tail = 0
    let next = 0
    for (let x = 0; x < width; x++) {
      const windowEnd = Math.min(width - 1, x + radius)
      while (next <= windowEnd) {
        const value = pixels.data[(rowOffset + next) * 4 + 3]
        while (tail > head && pixels.data[(rowOffset + queue[tail - 1]) * 4 + 3] >= value) tail--
        queue[tail++] = next++
      }
      const windowStart = Math.max(0, x - radius)
      while (head < tail && queue[head] < windowStart) head++
      horizontal[rowOffset + x] = pixels.data[(rowOffset + queue[head]) * 4 + 3]
    }
  }

  for (let x = 0; x < width; x++) {
    let head = 0
    let tail = 0
    let next = 0
    for (let y = 0; y < height; y++) {
      const windowEnd = Math.min(height - 1, y + radius)
      while (next <= windowEnd) {
        const value = horizontal[next * width + x]
        while (tail > head && horizontal[queue[tail - 1] * width + x] >= value) tail--
        queue[tail++] = next++
      }
      const windowStart = Math.max(0, y - radius)
      while (head < tail && queue[head] < windowStart) head++
      pixels.data[(y * width + x) * 4 + 3] = horizontal[queue[head] * width + x]
    }
  }

  context.putImageData(pixels, 0, 0)
}

export function composePhotoWithBackground(
  image: HTMLCanvasElement,
  mask: HTMLCanvasElement | undefined,
  backgroundColor: string,
  edgeSoftness = 0,
  maskContraction = 0,
): HTMLCanvasElement {
  const output = document.createElement('canvas')
  output.width = image.width
  output.height = image.height
  const context = output.getContext('2d')
  if (!context) throw new Error('Unable to prepare the background-removal preview.')
  if (backgroundColor !== 'transparent') {
    context.fillStyle = backgroundColor
    context.fillRect(0, 0, output.width, output.height)
  }
  if (!mask) {
    context.drawImage(image, 0, 0)
    return output
  }
  const foreground = document.createElement('canvas')
  foreground.width = image.width
  foreground.height = image.height
  const foregroundContext = foreground.getContext('2d')
  if (!foregroundContext) throw new Error('Unable to prepare the foreground photo.')
  foregroundContext.drawImage(image, 0, 0)
  const maskLayer = document.createElement('canvas')
  maskLayer.width = mask.width
  maskLayer.height = mask.height
  const maskContext = maskLayer.getContext('2d')
  if (!maskContext) throw new Error('Unable to prepare the foreground mask.')
  if (edgeSoftness > 0) maskContext.filter = `blur(${edgeSoftness}px)`
  maskContext.drawImage(mask, 0, 0)
  if (maskContraction > 0) contractMask(maskLayer, Math.round(maskContraction))
  foregroundContext.globalCompositeOperation = 'destination-in'
  foregroundContext.drawImage(maskLayer, 0, 0, image.width, image.height)
  context.drawImage(foreground, 0, 0)
  foreground.width = 0
  foreground.height = 0
  maskLayer.width = 0
  maskLayer.height = 0
  return output
}
