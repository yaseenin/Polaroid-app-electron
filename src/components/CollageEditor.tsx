import { useCallback, useMemo, useRef, useState } from 'react'
import type { Photo } from '../types'
import './CollageEditor.css'

type Props = {
  photos: Photo[]
  onClose: () => void
}

type CollagePhoto = {
  id: number
  x: number
  y: number
  width: number
  height: number
  rotation: number
  zIndex: number
}

const PATTERN_OPTIONS: { id: string; label: string }[] = [
  { id: 'regular-pile', label: 'Regular Picture Pile' },
  { id: 'advanced-pile', label: 'Advanced Picture Pile' },
  { id: 'overlapping', label: 'Overlapping Picture Collage' },
  { id: 'picture-grid', label: 'Picture Grid' },
  { id: 'random-grid', label: 'Random Picture Grid' },
  { id: 'equal-grid', label: 'Equal-sized Picture Grid' },
  { id: 'unequal-grid', label: 'Unequal-sized Picture Grid' },
  { id: 'mosaic', label: 'Mosaic Collage' },
  { id: 'zig-mosaic', label: 'Zig Mosaic Collage' },
  { id: 'zigzag', label: 'Zigzag Collage' },
  { id: 'center-frame', label: 'Center Frame Collage' },
  { id: 'symmetrical-center-frame', label: 'Symmetrical Center Frame Collage' },
  { id: 'photo-hive', label: 'PhotoHive / Honeycomb Collage' },
  { id: 'circle', label: 'Circle Collage' },
  { id: 'hexagon', label: 'Hexagon Collage' },
  { id: 'diamond', label: 'Diamond Collage' },
  { id: 'side-by-side', label: 'Side-by-Side Collage' },
  { id: 'photo-gallery', label: 'Photo Gallery Collage' },
  { id: 'contact-sheet', label: 'Contact Sheet' },
  { id: 'polaroid', label: 'Polaroid Collage' },
  { id: 'postage-stamp', label: 'Postage Stamp Collage' },
  { id: 'family-tree', label: 'Family Tree Collage' },
  { id: 'mood-board', label: 'Mood Board' },
  { id: 'photo-montage', label: 'Photo Montage' },
  { id: 'random', label: 'Random Collage' },
]

const MIN_PHOTO_SIZE = 120
const MAX_PHOTO_SIZE = 320
const MAX_ROTATION = 12

function randomRange(min: number, max: number): number {
  return Math.random() * (max - min) + min
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max)
}

export function CollageEditor({ photos, onClose }: Props) {
  const canvasRef = useRef<HTMLDivElement>(null)
  const [patternId, setPatternId] = useState<string>('regular-pile')
  const [selectedPhotoId, setSelectedPhotoId] = useState<number | null>(null)
  const [canvasWidth, setCanvasWidth] = useState(1200)
  const [canvasHeight, setCanvasHeight] = useState(1200)
  const [backgroundColor, setBackgroundColor] = useState('#ffffff')
  const [spacing, setSpacing] = useState(20)
  const [collagePhotos, setCollagePhotos] = useState<CollagePhoto[]>([])

  const pattern = useMemo(() => PATTERN_OPTIONS.find((p) => p.id === patternId)!, [patternId])

  const handleClose = useCallback(() => {
    onClose()
  }, [onClose])

  const handleAddPhotos = useCallback(() => {
    const input = document.createElement('input')
    input.type = 'file'
    input.accept = 'image/jpeg,image/png,image/bmp,image/tiff,image/gif'
    input.multiple = true
    input.onchange = (event) => {
      const files = Array.from((event.target as HTMLInputElement).files ?? [])
      // Photos are managed by the parent app; this is a placeholder for future import wiring.
      console.log('Selected files for collage:', files.map((f) => f.name))
    }
    input.click()
  }, [])

  const handleShuffle = useCallback(() => {
    setCollagePhotos((prev) =>
      prev.map((cp) => ({
        ...cp,
        x: randomRange(0, canvasWidth - cp.width),
        y: randomRange(0, canvasHeight - cp.height),
        rotation: randomRange(-MAX_ROTATION, MAX_ROTATION),
        zIndex: cp.zIndex + 1,
      }))
    )
  }, [canvasWidth, canvasHeight])

  const handleExport = useCallback(() => {
    // Placeholder: export collage as JPEG/PNG/TIFF.
    console.log('Export collage')
  }, [])

  // Regular Picture Pile layout: scatter photos across the canvas with random
  // positions, sizes, and slight rotations so they overlap like a pile of prints.
  const handleLayoutRegularPile = useCallback(() => {
    if (photos.length === 0) {
      setCollagePhotos([])
      return
    }

    const area = canvasWidth * canvasHeight
    const perPhoto = area / photos.length
    const baseSize = Math.sqrt(perPhoto) * 0.55
    const size = clamp(baseSize, MIN_PHOTO_SIZE, MAX_PHOTO_SIZE)

    const next: CollagePhoto[] = photos.map((photo, index) => {
      const w = size * randomRange(0.75, 1.25)
      const h = size * randomRange(0.75, 1.25)
      return {
        id: photo.id,
        x: randomRange(0, Math.max(1, canvasWidth - w)),
        y: randomRange(0, Math.max(1, canvasHeight - h)),
        width: w,
        height: h,
        rotation: randomRange(-MAX_ROTATION, MAX_ROTATION),
        zIndex: index + 1,
      }
    })

    setCollagePhotos(next)
  }, [photos, canvasWidth, canvasHeight])

  const handleDragStart = useCallback(
    (photoId: number) => {
      setSelectedPhotoId(photoId)
    },
    [setSelectedPhotoId]
  )

  const handleDragMove = useCallback(
    (photoId: number, dx: number, dy: number) => {
      setCollagePhotos((prev) =>
        prev.map((cp) => {
          if (cp.id !== photoId) return cp
          return {
            ...cp,
            x: clamp(cp.x + dx, 0, canvasWidth - cp.width),
            y: clamp(cp.y + dy, 0, canvasHeight - cp.height),
            zIndex: 1000 + prev.length,
          }
        })
      )
    },
    [canvasWidth, canvasHeight]
  )

  const handleDragEnd = useCallback(() => {
    // Drag handled via window listeners below.
  }, [])

  // Re-run the pile layout whenever photos, canvas size, or spacing changes.
  useMemo(() => {
    handleLayoutRegularPile()
  }, [photos, canvasWidth, canvasHeight, spacing, handleLayoutRegularPile])

  // Mouse drag support for repositioning photos within the pile.
  useMemo(() => {
    let draggingId: number | null = null
    let startX = 0
    let startY = 0

    const onMove = (event: MouseEvent) => {
      if (draggingId === null) return
      const dx = event.clientX - startX
      const dy = event.clientY - startY
      handleDragMove(draggingId, dx, dy)
    }

    const onUp = () => {
      if (draggingId === null) return
      draggingId = null
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
      handleDragEnd()
    }

    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)

    return () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
    }
  }, [handleDragMove, handleDragEnd])

  return (
    <div className="collage-editor">
      <header className="collage-header">
        <button className="collage-button" title="Close" aria-label="Close Collage Editor" onClick={handleClose}>
          ✕
        </button>
        <h1 className="collage-title">Export to Collage</h1>
        <div className="collage-toolbar">
          <button className="collage-button" title="Add Photos" aria-label="Add Photos" onClick={handleAddPhotos}>
            + Photos
          </button>
          <select
            className="collage-select"
            value={patternId}
            onChange={(event) => setPatternId(event.currentTarget.value)}
            aria-label="Collage pattern"
          >
            {PATTERN_OPTIONS.map((option) => (
              <option key={option.id} value={option.id}>
                {option.label}
              </option>
            ))}
          </select>
          <button className="collage-button" title="Shuffle" aria-label="Shuffle Collage" onClick={handleShuffle}>
            Shuffle
          </button>
          <button className="collage-button" title="Export" aria-label="Export Collage" onClick={handleExport}>
            Export
          </button>
        </div>
      </header>

      <div className="collage-body">
        <aside className="collage-sidebar">
          <div className="collage-panel">
            <h2 className="collage-panel-title">Canvas</h2>
            <div className="collage-field">
              <label>Width (px)</label>
              <input
                type="number"
                min="100"
                value={canvasWidth}
                onChange={(event) => setCanvasWidth(Number(event.currentTarget.value) || 100)}
                aria-label="Canvas width"
              />
            </div>
            <div className="collage-field">
              <label>Height (px)</label>
              <input
                type="number"
                min="100"
                value={canvasHeight}
                onChange={(event) => setCanvasHeight(Number(event.currentTarget.value) || 100)}
                aria-label="Canvas height"
              />
            </div>
            <div className="collage-field">
              <label>Background colour</label>
              <input
                type="color"
                value={backgroundColor}
                onChange={(event) => setBackgroundColor(event.currentTarget.value)}
                aria-label="Background colour"
              />
            </div>
            <div className="collage-field">
              <label>Spacing (px)</label>
              <input
                type="number"
                min="0"
                value={spacing}
                onChange={(event) => setSpacing(Number(event.currentTarget.value) || 0)}
                aria-label="Spacing between photos"
              />
            </div>
          </div>
        </aside>

        <main className="collage-stage">
          <div
            ref={canvasRef}
            className="collage-canvas"
            style={{
              width: canvasWidth,
              height: canvasHeight,
              backgroundColor,
            }}
          >
            {collagePhotos.map((cp) => {
              const photo = photos.find((p) => p.id === cp.id)
              if (!photo) return null
              const isSelected = selectedPhotoId === cp.id
              return (
                <div
                  key={cp.id}
                  className={`collage-photo ${isSelected ? 'selected' : ''}`}
                  style={{
                    left: cp.x,
                    top: cp.y,
                    width: cp.width,
                    height: cp.height,
                    transform: `rotate(${cp.rotation}deg)`,
                    zIndex: cp.zIndex,
                  }}
                  onMouseDown={(event) => {
                    event.preventDefault()
                    handleDragStart(cp.id)
                  }}
                  onClick={() => setSelectedPhotoId(cp.id)}
                  title={photo.name}
                >
                  <img src={photo.url} alt={photo.name} className="collage-photo-img" />
                </div>
              )
            })}
          </div>
        </main>
      </div>

      <footer className="collage-footer">
        <span className="collage-status">
          {photos.length} photo{photos.length === 1 ? '' : 's'} &bull; Pattern: {pattern.label}
        </span>
      </footer>
    </div>
  )
}
