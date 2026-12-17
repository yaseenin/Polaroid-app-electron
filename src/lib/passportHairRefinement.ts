import { pipeline } from '@huggingface/transformers'

type PortraitMattingPipeline = (images: string[]) => Promise<Array<{ toCanvas: () => HTMLCanvasElement }>>

let mattingPipelinePromise: Promise<PortraitMattingPipeline> | null = null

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

export async function refinePortraitMatte(image: HTMLImageElement): Promise<HTMLCanvasElement> {
  const input = document.createElement('canvas')
  input.width = image.naturalWidth
  input.height = image.naturalHeight
  const inputContext = input.getContext('2d')
  if (!inputContext) throw new Error('Unable to prepare the photo for hair refinement.')
  inputContext.drawImage(image, 0, 0)

  const blob = await new Promise<Blob>((resolve, reject) => {
    input.toBlob(value => value ? resolve(value) : reject(new Error('Unable to encode the photo for hair refinement.')), 'image/png')
  })
  const sourceUrl = URL.createObjectURL(blob)
  try {
    const model = await getMattingPipeline()
    const results = await model([sourceUrl])
    if (!results[0]) throw new Error('The hair-refinement model did not return a matte.')
    const matte = results[0].toCanvas()
    const matteContext = matte.getContext('2d', { willReadFrequently: true })
    if (!matteContext) throw new Error('Unable to read the refined hair matte.')

    const resized = document.createElement('canvas')
    resized.width = image.naturalWidth
    resized.height = image.naturalHeight
    const resizedContext = resized.getContext('2d')
    if (!resizedContext) throw new Error('Unable to prepare the refined hair mask.')
    resizedContext.imageSmoothingEnabled = true
    resizedContext.imageSmoothingQuality = 'high'
    resizedContext.drawImage(matte, 0, 0, resized.width, resized.height)

    const pixels = resizedContext.getImageData(0, 0, resized.width, resized.height)
    let minAlpha = 255
    let maxAlpha = 0
    for (let i = 3; i < pixels.data.length; i += 4) {
      minAlpha = Math.min(minAlpha, pixels.data[i])
      maxAlpha = Math.max(maxAlpha, pixels.data[i])
    }
    const useAlphaChannel = minAlpha < 250 && maxAlpha > 5
    for (let i = 0; i < pixels.data.length; i += 4) {
      const alpha = useAlphaChannel ? pixels.data[i + 3] : pixels.data[i]
      pixels.data[i] = 255
      pixels.data[i + 1] = 255
      pixels.data[i + 2] = 255
      pixels.data[i + 3] = alpha
    }
    resizedContext.putImageData(pixels, 0, 0)
    matte.width = 0
    matte.height = 0
    return resized
  } finally {
    URL.revokeObjectURL(sourceUrl)
    input.width = 0
    input.height = 0
  }
}
