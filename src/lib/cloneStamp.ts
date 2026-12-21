import type { CloneStampStroke } from '../types'

/**
 * Applies editable Clone Stamp strokes to a processed/cropped canvas.
 * Stroke coordinates and radius are normalized, so preview and export use
 * the same geometry at different resolutions. The original source canvas is
 * never modified; each stroke samples from a snapshot taken before that stroke.
 */
export function applyCloneStampStrokes(
  canvas: HTMLCanvasElement,
  strokes: CloneStampStroke[],
): HTMLCanvasElement {
  if (!strokes.length || canvas.width < 1 || canvas.height < 1) return canvas

  const context = canvas.getContext('2d')
  if (!context) throw new Error('Unable to apply Clone Stamp edits.')

  const scale = Math.max(canvas.width, canvas.height)
  for (const stroke of strokes) {
    if (!stroke.points.length) continue
    const snapshot = document.createElement('canvas')
    snapshot.width = canvas.width
    snapshot.height = canvas.height
    const snapshotContext = snapshot.getContext('2d')
    if (!snapshotContext) throw new Error('Unable to sample Clone Stamp source pixels.')
    snapshotContext.drawImage(canvas, 0, 0)

    const radius = Math.max(0.5, stroke.radius * scale)
    const diameter = Math.max(1, Math.ceil(radius * 2))
    const hardness = Math.max(0, Math.min(1, stroke.hardness))
    const opacity = Math.max(0, Math.min(1, stroke.opacity))
    const stamp = document.createElement('canvas')
    stamp.width = diameter
    stamp.height = diameter
    const stampContext = stamp.getContext('2d')
    if (!stampContext) throw new Error('Unable to render Clone Stamp brush.')

    for (const point of stroke.points) {
      const sourceX = point.sourceX * canvas.width
      const sourceY = point.sourceY * canvas.height
      const destX = point.x * canvas.width
      const destY = point.y * canvas.height
      stampContext.clearRect(0, 0, diameter, diameter)
      stampContext.drawImage(
        snapshot,
        sourceX - radius, sourceY - radius, radius * 2, radius * 2,
        0, 0, diameter, diameter,
      )
      if (hardness < 1) {
        const mask = stampContext.createRadialGradient(
          radius, radius, radius * hardness, radius, radius, radius,
        )
        mask.addColorStop(0, 'rgba(0,0,0,1)')
        mask.addColorStop(1, 'rgba(0,0,0,0)')
        stampContext.globalCompositeOperation = 'destination-in'
        stampContext.fillStyle = mask
        stampContext.fillRect(0, 0, diameter, diameter)
        stampContext.globalCompositeOperation = 'source-over'
      }
      context.save()
      context.globalAlpha = opacity
      context.drawImage(stamp, destX - radius, destY - radius, diameter, diameter)
      context.restore()
    }
    snapshot.width = 0
    snapshot.height = 0
    stamp.width = 0
    stamp.height = 0
  }
  return canvas
}
