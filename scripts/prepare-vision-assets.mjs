import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const wasmSource = path.join(root, 'node_modules', '@mediapipe', 'tasks-vision', 'wasm')
const wasmTarget = path.join(root, 'public', 'mediapipe', 'wasm')
const modelTarget = path.join(root, 'public', 'mediapipe', 'models', 'blaze_face_short_range.tflite')
const selfieModelTarget = path.join(root, 'public', 'mediapipe', 'models', 'selfie_segmenter.tflite')
const modelUrl = 'https://storage.googleapis.com/mediapipe-models/face_detector/blaze_face_short_range/float16/1/blaze_face_short_range.tflite'
const selfieModelUrl = 'https://storage.googleapis.com/mediapipe-models/image_segmenter/selfie_segmenter/float16/latest/selfie_segmenter.tflite'

await fs.access(wasmSource).catch(() => {
  throw new Error('MediaPipe Tasks Vision is not installed. Run npm install first.')
})
await fs.mkdir(path.dirname(wasmTarget), { recursive: true })
await fs.rm(wasmTarget, { recursive: true, force: true })
await fs.cp(wasmSource, wasmTarget, { recursive: true })

await fs.mkdir(path.dirname(modelTarget), { recursive: true })
try {
  await fs.access(modelTarget)
  console.log('MediaPipe model already downloaded.')
} catch {
  console.log('Downloading the MediaPipe face-detection model for local use…')
  const response = await fetch(modelUrl)
  if (!response.ok) throw new Error('Unable to download MediaPipe model: HTTP ' + response.status)
  const temporaryPath = modelTarget + '.download'
  await fs.writeFile(temporaryPath, Buffer.from(await response.arrayBuffer()))
  await fs.rename(temporaryPath, modelTarget)
}

try {
  await fs.access(selfieModelTarget)
  console.log('MediaPipe selfie-segmentation model already downloaded.')
} catch {
  console.log('Downloading the lightweight MediaPipe selfie-segmentation model for local use…')
  const response = await fetch(selfieModelUrl)
  if (!response.ok) throw new Error('Unable to download MediaPipe selfie-segmentation model: HTTP ' + response.status)
  const temporaryPath = selfieModelTarget + '.download'
  await fs.writeFile(temporaryPath, Buffer.from(await response.arrayBuffer()))
  await fs.rename(temporaryPath, selfieModelTarget)
}
console.log('MediaPipe WASM and model assets are ready.')
