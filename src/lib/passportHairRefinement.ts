import { AutoModel, AutoProcessor, RawImage, pipeline } from '@huggingface/transformers'

type PortraitMattingPipeline = (images: string[]) => Promise<Array<{ toCanvas: () => HTMLCanvasElement }>>
type TensorLike = Parameters<typeof RawImage.fromTensor>[0]
type BiRefNetModel = (inputs: { input_image: unknown }) => Promise<{ output_image: TensorLike[] }>
type BiRefNetProcessor = (image: unknown) => Promise<{ pixel_values: unknown }>

let mattingPipelinePromise: Promise<PortraitMattingPipeline> | null = null
let biRefNetModelPromise: Promise<BiRefNetModel> | null = null
let biRefNetProcessorPromise: Promise<BiRefNetProcessor> | null = null

async function getMattingPipeline(): Promise<PortraitMattingPipeline> {
  if (!mattingPipelinePromise) {
    mattingPipelinePromise = pipeline(
      'background-removal',
      'onnx-community/modnet-webnn',
      { dtype: 'fp32' },
    ) as unknown as Promise<PortraitMattingPipeline>
    mattingPipelinePromise.catch(() => {
      mattingPipelinePromise = null
    })
  }
  return mattingPipelinePromise
}

async function getBiRefNet(): Promise<{ model: BiRefNetModel; processor: BiRefNetProcessor }> {
  if (!biRefNetModelPromise) {
    biRefNetModelPromise = AutoModel.from_pretrained(
      'onnx-community/BiRefNet-portrait-ONNX',
      { dtype: 'fp16' },
    ) as unknown as Promise<BiRefNetModel>
    biRefNetModelPromise.catch(() => {
      biRefNetModelPromise = null
    })
  }
  if (!biRefNetProcessorPromise) {
    biRefNetProcessorPromise = AutoProcessor.from_pretrained(
      'onnx-community/BiRefNet-portrait-ONNX',
    ) as unknown as Promise<BiRefNetProcessor>
    biRefNetProcessorPromise.catch(() => {
      biRefNetProcessorPromise = null
    })
  }
  const [model, processor] = await Promise.all([biRefNetModelPromise, biRefNetProcessorPromise])
  return { model, processor }
}

function alphaCanvasFromImage(source: HTMLCanvasElement, width: number, height: number, preferAlpha: boolean): HTMLCanvasElement {
  const resized = document.createElement('canvas')
  resized.width = width
  resized.height = height
  const context = resized.getContext('2d', { willReadFrequently: true })
  if (!context) throw new Error('Unable to prepare the refined hair mask.')
  context.imageSmoothingEnabled = true
  context.imageSmoothingQuality = 'high'
  context.drawImage(source, 0, 0, width, height)
  const pixels = context.getImageData(0, 0, width, height)
  let minAlpha = 255
  let maxAlpha = 0
  for (let i = 3; i < pixels.data.length; i += 4) {
    minAlpha = Math.min(minAlpha, pixels.data[i])
    maxAlpha = Math.max(maxAlpha, pixels.data[i])
  }
  const useAlphaChannel = preferAlpha && minAlpha < 250 && maxAlpha > 5
  for (let i = 0; i < pixels.data.length; i += 4) {
    const alpha = useAlphaChannel ? pixels.data[i + 3] : pixels.data[i]
    pixels.data[i] = 255
    pixels.data[i + 1] = 255
    pixels.data[i + 2] = 255
    pixels.data[i + 3] = alpha
  }
  context.putImageData(pixels, 0, 0)
  return resized
}

export async function refinePortraitMatte(image: HTMLImageElement): Promise<HTMLCanvasElement> {
  const width = image.naturalWidth
  const height = image.naturalHeight
  const input = document.createElement('canvas')
  input.width = width
  input.height = height
  const inputContext = input.getContext('2d')
  if (!inputContext) throw new Error('Unable to prepare the photo for background refinement.')
  inputContext.drawImage(image, 0, 0)

  const blob = await new Promise<Blob>((resolve, reject) => {
    input.toBlob(value => value ? resolve(value) : reject(new Error('Unable to encode the photo for background refinement.')), 'image/png')
  })
  const sourceUrl = URL.createObjectURL(blob)
  let modNetCanvas: HTMLCanvasElement | null = null
  let biRefNetCanvas: HTMLCanvasElement | null = null
  try {
    const [mattingModel, biRefNet] = await Promise.all([getMattingPipeline(), getBiRefNet()])
    const [mattingResults, rawImage] = await Promise.all([
      mattingModel([sourceUrl]),
      RawImage.fromURL(sourceUrl),
    ])
    if (!mattingResults[0]) throw new Error('The hair-refinement model did not return a matte.')
    modNetCanvas = mattingResults[0].toCanvas()

    const { pixel_values } = await biRefNet.processor(rawImage)
    const prediction = await biRefNet.model({ input_image: pixel_values })
    if (!prediction.output_image?.[0]) throw new Error('The portrait segmentation model did not return a mask.')
    const biRefNetMask = await RawImage.fromTensor(
      prediction.output_image[0].sigmoid().mul(255).to('uint8'),
    )
    const resizedBiRefNetMask = await biRefNetMask.resize(width, height)
    biRefNetCanvas = resizedBiRefNetMask.toCanvas()
    if (!biRefNetCanvas) throw new Error('Unable to create the portrait segmentation mask.')

    const modNetMask = alphaCanvasFromImage(modNetCanvas, width, height, true)
    const biRefNetMaskCanvas = alphaCanvasFromImage(biRefNetCanvas, width, height, false)
    const modNetContext = modNetMask.getContext('2d', { willReadFrequently: true })
    const biRefNetContext = biRefNetMaskCanvas.getContext('2d', { willReadFrequently: true })
    if (!modNetContext || !biRefNetContext) throw new Error('Unable to combine the portrait masks.')
    const modNetPixels = modNetContext.getImageData(0, 0, width, height)
    const biRefNetPixels = biRefNetContext.getImageData(0, 0, width, height)
    const combined = document.createElement('canvas')
    combined.width = width
    combined.height = height
    const combinedContext = combined.getContext('2d')
    if (!combinedContext) throw new Error('Unable to create the combined portrait mask.')
    const output = combinedContext.createImageData(width, height)

    for (let i = 0; i < output.data.length; i += 4) {
      const fineMatte = modNetPixels.data[i + 3]
      const subjectConfidence = biRefNetPixels.data[i + 3]
      let alpha: number
      if (subjectConfidence >= 224) {
        alpha = Math.max(subjectConfidence, fineMatte)
      } else if (subjectConfidence <= 26) {
        alpha = Math.min(subjectConfidence, fineMatte)
      } else {
        const blend = subjectConfidence / 255
        alpha = fineMatte * 0.65 + subjectConfidence * 0.35
        if (blend < 0.35) alpha = Math.min(alpha, subjectConfidence + 24)
        else if (blend > 0.65) alpha = Math.max(alpha, subjectConfidence - 24)
      }
      output.data[i] = 255
      output.data[i + 1] = 255
      output.data[i + 2] = 255
      output.data[i + 3] = Math.max(0, Math.min(255, Math.round(alpha)))
    }
    combinedContext.putImageData(output, 0, 0)

    const refined = document.createElement('canvas')
    refined.width = width
    refined.height = height
    const refinedContext = refined.getContext('2d')
    if (!refinedContext) throw new Error('Unable to finish the refined portrait mask.')
    refinedContext.filter = 'blur(0.45px)'
    refinedContext.drawImage(combined, 0, 0)
    modNetMask.width = 0
    modNetMask.height = 0
    biRefNetMaskCanvas.width = 0
    biRefNetMaskCanvas.height = 0
    combined.width = 0
    combined.height = 0
    return refined
  } finally {
    if (modNetCanvas) {
      modNetCanvas.width = 0
      modNetCanvas.height = 0
    }
    if (biRefNetCanvas) {
      biRefNetCanvas.width = 0
      biRefNetCanvas.height = 0
    }
    URL.revokeObjectURL(sourceUrl)
    input.width = 0
    input.height = 0
  }
}
