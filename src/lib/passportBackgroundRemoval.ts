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
    const personMask = result.confidenceMasks?.[1]
    if (!personMask) throw new Error('The segmentation model did not return a person mask.')
    const values = personMask.getAsFloat32Array()
    const canvas = document.createElement('canvas')
    canvas.width = personMask.width
    canvas.height = personMask.height
    const context = canvas.getContext('2d')
    if (!context) throw new Error('Unable to prepare the background mask.')
    const pixels = new ImageData(canvas.width, canvas.height)
    for (let i = 0; i < values.length; i++) {
      const alpha = Math.max(0, Math.min(255, Math.round(values[i] * 255)))
      const offset = i * 4
      pixels.data[offset] = 255
      pixels.data[offset + 1] = 255
      pixels.data[offset + 2] = 255
      pixels.data[offset + 3] = alpha
    }
    context.putImageData(pixels, 0, 0)
    return canvas
  } finally {
    result.close()
  }
}

export function composePhotoWithBackground(
  image: HTMLCanvasElement,
  mask: HTMLCanvasElement | undefined,
  backgroundColor: string,
  edgeSoftness = 0,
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
  foregroundContext.globalCompositeOperation = 'destination-in'
  foregroundContext.drawImage(maskLayer, 0, 0, image.width, image.height)
  context.drawImage(foreground, 0, 0)
  foreground.width = 0
  foreground.height = 0
  maskLayer.width = 0
  maskLayer.height = 0
  return output
}
