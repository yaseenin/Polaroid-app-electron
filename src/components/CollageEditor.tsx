import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { PointerEvent as ReactPointerEvent } from 'react'
import type { Photo, CropApplied } from '../types'
import { buildAdjustmentOperations, type AdjustmentSettings } from '../engine/polaroidEngine'
import { renderProcessedImageAsync } from '../engine/renderProcessed'
import { createCroppedCanvas } from '../lib/canvasUtils'
import { formatDateTimeForFilename } from '../lib/fileTimestamp'
import './CollageEditor.css'

type Props = {
  photos: Photo[]
  onClose: () => void
  /** Optional: called with files picked via "+ Photos" so the parent can add them to `photos`. */
  onAddPhotos?: (files: File[]) => void
  /** Per-photo adjustments made in the main editor; applied to the collage copy of each photo. */
  settingsByPhoto: Record<number, AdjustmentSettings>
  /** Per-photo applied crops made in the main editor; applied to the collage copy of each photo. */
  cropAppliedByPhoto: Record<number, CropApplied | null>
}

type Shape = 'rect' | 'circle' | 'hexagon' | 'diamond'
type Frame = 'none' | 'border' | 'polaroid' | 'gallery' | 'stamp' | 'contact'

type LayoutItem = {
  x: number
  y: number
  width: number
  height: number
  rotation: number
  shape: Shape
  frame: Frame
  caption?: boolean
}

type CollagePhoto = LayoutItem & {
  id: number
  zIndex: number
}

type Rect = { x: number; y: number; w: number; h: number }
type Ctx = { n: number; W: number; H: number; gap: number; rect: Rect; rnd: () => number }
type LayoutResult = { items: LayoutItem[]; links?: [number, number][] }
type Layout = (c: Ctx) => LayoutItem[] | LayoutResult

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

type PaperSizeOption = { id: string; label: string; widthMm: number; heightMm: number }

const PAPER_SIZE_OPTIONS: PaperSizeOption[] = [
  { id: '3r', label: '3R (3.5 × 5 in)', widthMm: 89, heightMm: 127 },
  { id: '4r', label: '4R (4 × 6 in)', widthMm: 102, heightMm: 152 },
  { id: '5r', label: '5R (5 × 7 in)', widthMm: 127, heightMm: 178 },
  { id: '6r', label: '6R (6 × 8 in)', widthMm: 152, heightMm: 203 },
  { id: '8r', label: '8R (8 × 10 in)', widthMm: 203, heightMm: 254 },
  { id: '10r', label: '10R (10 × 12 in)', widthMm: 254, heightMm: 305 },
  { id: 'a6', label: 'A6', widthMm: 105, heightMm: 148 },
  { id: 'a5', label: 'A5', widthMm: 148, heightMm: 210 },
  { id: 'a4', label: 'A4', widthMm: 210, heightMm: 297 },
  { id: 'a3', label: 'A3', widthMm: 297, heightMm: 420 },
  { id: 'a2', label: 'A2', widthMm: 420, heightMm: 594 },
  { id: 'letter', label: 'US Letter', widthMm: 215.9, heightMm: 279.4 },
  { id: 'legal', label: 'US Legal', widthMm: 215.9, heightMm: 355.6 },
  { id: 'tabloid', label: 'US Tabloid', widthMm: 279.4, heightMm: 431.8 },
]

function paperSizePixels(mm: number): number {
  return Math.round((mm / 25.4) * 300)
}

const MAX_ROTATION = 12
const SQ3 = Math.sqrt(3)

/** Longest side (px) of the small edited copies shown in the on-screen preview. Kept small so opening the editor stays light. */
const MAX_PREVIEW_SRC = 1200

/** Longest side (px) of the edited copy used at export time. Built one photo at a time. */
const MAX_COLLAGE_SRC = 3200

/* -------------------------------------------------------------------------- */
/*  Helpers                                                                   */
/* -------------------------------------------------------------------------- */

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max)
}

/** Seeded RNG (mulberry32) so a layout is reproducible until "Shuffle" picks a new seed. */
function createRng(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function rr(rnd: () => number, min: number, max: number): number {
  return rnd() * (max - min) + min
}

function box(
  x: number,
  y: number,
  width: number,
  height: number,
  extra: Partial<LayoutItem> = {}
): LayoutItem {
  return { x, y, width, height, rotation: 0, shape: 'rect', frame: 'none', ...extra }
}

function scatter(rect: Rect, w: number, h: number, rnd: () => number) {
  const cw = Math.min(w, rect.w)
  const ch = Math.min(h, rect.h)
  return {
    x: rect.x + rnd() * (rect.w - cw),
    y: rect.y + rnd() * (rect.h - ch),
    w: cw,
    h: ch,
  }
}

function gridDims(n: number, w: number, h: number) {
  let cols = clamp(Math.ceil(Math.sqrt((n * w) / h)), 1, n)
  let rows = Math.ceil(n / cols)
  while (cols > 1 && (cols - 1) * rows >= n) cols--
  rows = Math.ceil(n / cols)
  return { cols, rows }
}

/** Random weights that sum to (total - gaps). */
function weights(rnd: () => number, k: number, total: number, gap: number, lo = 0.6, hi = 1.5) {
  const ws = Array.from({ length: k }, () => rr(rnd, lo, hi))
  const sum = ws.reduce((a, b) => a + b, 0)
  const avail = Math.max(1, total - gap * (k - 1))
  return ws.map((w) => (w / sum) * avail)
}

/** Equal cells of a fixed aspect ratio (w/h), as large as possible, centred; last row centred. */
function uniformGrid(n: number, rect: Rect, gap: number, aspect: number): Rect[] {
  let best = { cols: 1, rows: n, w: 0, h: 0 }
  for (let cols = 1; cols <= n; cols++) {
    const rows = Math.ceil(n / cols)
    let w = (rect.w - gap * (cols - 1)) / cols
    let h = w / aspect
    const maxH = (rect.h - gap * (rows - 1)) / rows
    if (h > maxH) {
      h = maxH
      w = h * aspect
    }
    if (w > best.w) best = { cols, rows, w, h }
  }
  const { cols, rows, w, h } = best
  const gridW = cols * w + gap * (cols - 1)
  const gridH = rows * h + gap * (rows - 1)
  const ox = rect.x + (rect.w - gridW) / 2
  const oy = rect.y + (rect.h - gridH) / 2
  const out: Rect[] = []
  for (let i = 0; i < n; i++) {
    const r = Math.floor(i / cols)
    const c = i % cols
    const count = r === rows - 1 ? n - cols * (rows - 1) : cols
    const off = ((cols - count) * (w + gap)) / 2
    out.push({ x: ox + off + c * (w + gap), y: oy + r * (h + gap), w, h })
  }
  return out
}

/** Recursive rectangle subdivision used by Mosaic and Zig Mosaic. */
function splitMosaic(
  rect: Rect,
  k: number,
  gap: number,
  rnd: () => number,
  mode: 'balanced' | 'zig',
  depth = 0
): Rect[] {
  if (k <= 1) return [rect]
  const k1 = mode === 'zig' ? 1 + Math.floor(rnd() * (k - 1)) : Math.floor(k / 2)
  const ratio = clamp((k1 / k) * (mode === 'zig' ? 1 : rr(rnd, 0.88, 1.12)), 0.18, 0.82)
  const longerIsWidth = rect.w >= rect.h
  const sideBySide = mode === 'zig' ? (depth % 2 === 0) === longerIsWidth : longerIsWidth
  let a: Rect
  let b: Rect
  if (sideBySide) {
    const w1 = Math.max(1, (rect.w - gap) * ratio)
    a = { x: rect.x, y: rect.y, w: w1, h: rect.h }
    b = { x: rect.x + w1 + gap, y: rect.y, w: Math.max(1, rect.w - gap - w1), h: rect.h }
  } else {
    const h1 = Math.max(1, (rect.h - gap) * ratio)
    a = { x: rect.x, y: rect.y, w: rect.w, h: h1 }
    b = { x: rect.x, y: rect.y + h1 + gap, w: rect.w, h: Math.max(1, rect.h - gap - h1) }
  }
  return [
    ...splitMosaic(a, k1, gap, rnd, mode, depth + 1),
    ...splitMosaic(b, k - k1, gap, rnd, mode, depth + 1),
  ]
}

/** Fit pointy-top hexagon cells (unit radius 1) into a rect. */
function hexItems(cells: { x: number; y: number }[], rect: Rect, gap: number): LayoutItem[] {
  if (cells.length === 0) return []
  const xs = cells.map((c) => c.x)
  const ys = cells.map((c) => c.y)
  const minX = Math.min(...xs) - SQ3 / 2
  const maxX = Math.max(...xs) + SQ3 / 2
  const minY = Math.min(...ys) - 1
  const maxY = Math.max(...ys) + 1
  const bw = maxX - minX
  const bh = maxY - minY
  const sc = Math.min(rect.w / bw, rect.h / bh)
  const ox = rect.x + (rect.w - bw * sc) / 2
  const oy = rect.y + (rect.h - bh * sc) / 2
  const fullW = SQ3 * sc
  const fullH = 2 * sc
  const f = clamp((fullW - gap) / fullW, 0.2, 1)
  const w = fullW * f
  const h = fullH * f
  return cells.map((c) => {
    const cx = ox + (c.x - minX) * sc
    const cy = oy + (c.y - minY) * sc
    return box(cx - w / 2, cy - h / 2, w, h, { shape: 'hexagon' })
  })
}

function ringItems(
  count: number,
  D: number,
  cx: number,
  cy: number,
  gap: number,
  out: LayoutItem[]
): void {
  if (count <= 0) return
  const diameter = Math.max(D, 24)
  if (count === 1) {
    const s = Math.max(8, diameter * 0.9 - gap)
    out.push(box(cx - s / 2, cy - s / 2, s, s, { shape: 'circle' }))
    return
  }
  const single = count <= 9
  const outer = single ? count : Math.ceil(count * 0.6)
  const sn = Math.sin(Math.PI / outer)
  const s = Math.max(8, (diameter * sn - gap) / (1 + sn))
  const radius = (diameter - s) / 2
  for (let i = 0; i < outer; i++) {
    const ang = -Math.PI / 2 + (2 * Math.PI * i) / outer
    out.push(
      box(cx + radius * Math.cos(ang) - s / 2, cy + radius * Math.sin(ang) - s / 2, s, s, {
        shape: 'circle',
      })
    )
  }
  if (!single) ringItems(count - outer, diameter - 2 * s - 2 * gap, cx, cy, gap, out)
}

/* -------------------------------------------------------------------------- */
/*  Layouts — each returns exactly `n` items, in photo order                   */
/* -------------------------------------------------------------------------- */

const LAYOUTS: Record<string, Layout> = {
  'regular-pile': ({ n, rect, rnd }) => {
    const base = clamp(Math.sqrt((rect.w * rect.h) / n) * 1.1, 60, Math.min(rect.w, rect.h) * 0.6)
    return Array.from({ length: n }, () => {
      const p = scatter(rect, base * rr(rnd, 0.75, 1.25), base * rr(rnd, 0.75, 1.25), rnd)
      return box(p.x, p.y, p.w, p.h, {
        rotation: rr(rnd, -MAX_ROTATION, MAX_ROTATION),
        frame: 'border',
      })
    })
  },

  'advanced-pile': ({ n, rect, rnd }) => {
    const base = clamp(Math.sqrt((rect.w * rect.h) / n) * 1.3, 50, Math.min(rect.w, rect.h) * 0.55)
    const bell = () => (rnd() + rnd() + rnd()) / 3
    return Array.from({ length: n }, () => {
      const s = base * rr(rnd, 0.6, 1.5)
      const aspect = rr(rnd, 0.8, 1.25)
      const w = Math.min(s * aspect, rect.w)
      const h = Math.min(s / aspect, rect.h)
      const x = clamp(rect.x + bell() * rect.w - w / 2, rect.x, rect.x + rect.w - w)
      const y = clamp(rect.y + bell() * rect.h - h / 2, rect.y, rect.y + rect.h - h)
      return box(x, y, w, h, { rotation: rr(rnd, -25, 25), frame: 'border' })
    })
  },

  overlapping: ({ n, rect, rnd }) => {
    const { cols, rows } = gridDims(n, rect.w, rect.h)
    const cw = rect.w / cols
    const ch = rect.h / rows
    return Array.from({ length: n }, (_, i) => {
      const r = Math.floor(i / cols)
      const c = i % cols
      const count = r === rows - 1 ? n - cols * (rows - 1) : cols
      const off = ((cols - count) * cw) / 2
      const w = Math.min(cw * 1.4, rect.w)
      const h = Math.min(ch * 1.4, rect.h)
      const cx = rect.x + off + (c + 0.5) * cw + rr(rnd, -0.12, 0.12) * cw
      const cy = rect.y + (r + 0.5) * ch + rr(rnd, -0.12, 0.12) * ch
      return box(
        clamp(cx - w / 2, rect.x, rect.x + rect.w - w),
        clamp(cy - h / 2, rect.y, rect.y + rect.h - h),
        w,
        h,
        { rotation: rr(rnd, -4, 4), frame: 'border' }
      )
    })
  },

  'picture-grid': ({ n, rect, gap }) => {
    const { cols, rows } = gridDims(n, rect.w, rect.h)
    const cw = (rect.w - gap * (cols - 1)) / cols
    const ch = (rect.h - gap * (rows - 1)) / rows
    return Array.from({ length: n }, (_, i) => {
      const r = Math.floor(i / cols)
      const c = i % cols
      const count = r === rows - 1 ? n - cols * (rows - 1) : cols
      const off = ((cols - count) * (cw + gap)) / 2
      return box(rect.x + off + c * (cw + gap), rect.y + r * (ch + gap), cw, ch)
    })
  },

  'random-grid': ({ n, rect, gap, rnd }) => {
    const { cols, rows } = gridDims(n, rect.w, rect.h)
    const colW = weights(rnd, cols, rect.w, gap)
    const rowH = weights(rnd, rows, rect.h, gap)
    const rowY: number[] = []
    let y = rect.y
    rowH.forEach((h) => {
      rowY.push(y)
      y += h + gap
    })
    return Array.from({ length: n }, (_, i) => {
      const r = Math.floor(i / cols)
      const c = i % cols
      const count = r === rows - 1 ? n - cols * (rows - 1) : cols
      const rowWidth = colW.slice(0, count).reduce((a, b) => a + b, 0) + gap * (count - 1)
      let x = rect.x + (rect.w - rowWidth) / 2
      for (let k = 0; k < c; k++) x += colW[k] + gap
      return box(x, rowY[r], colW[c], rowH[r])
    })
  },

  'equal-grid': ({ n, rect, gap }) =>
    uniformGrid(n, rect, gap, 1).map((g) => box(g.x, g.y, g.w, g.h)),

  'unequal-grid': ({ n, rect, gap, rnd }) => {
    const rows = clamp(Math.round(Math.sqrt((n * rect.h) / rect.w)), 1, n)
    const counts = Array<number>(rows).fill(Math.floor(n / rows))
    let extra = n - counts.reduce((a, b) => a + b, 0)
    while (extra > 0) {
      counts[Math.floor(rnd() * rows)]++
      extra--
    }
    for (let t = 0; t < rows * 2; t++) {
      const a = Math.floor(rnd() * rows)
      const b = Math.floor(rnd() * rows)
      if (a !== b && counts[a] > 1) {
        counts[a]--
        counts[b]++
      }
    }
    const rowH = weights(rnd, rows, rect.h, gap)
    const out: LayoutItem[] = []
    let y = rect.y
    counts.forEach((count, r) => {
      const ws = weights(rnd, count, rect.w, gap, 0.6, 1.6)
      let x = rect.x
      ws.forEach((w) => {
        out.push(box(x, y, w, rowH[r]))
        x += w + gap
      })
      y += rowH[r] + gap
    })
    return out
  },

  mosaic: ({ n, rect, gap, rnd }) =>
    splitMosaic(rect, n, gap, rnd, 'balanced').map((r) => box(r.x, r.y, r.w, r.h)),

  'zig-mosaic': ({ n, rect, gap, rnd }) =>
    splitMosaic(rect, n, gap, rnd, 'zig').map((r) => box(r.x, r.y, r.w, r.h)),

  zigzag: ({ n, rect, rnd }) => {
    const s = Math.max(20, Math.min(rect.w * 0.44, (2 * rect.h) / (n + 1)))
    const step = n > 1 ? (rect.h - s) / (n - 1) : 0
    return Array.from({ length: n }, (_, i) => {
      const left = i % 2 === 0
      const x = left ? rect.x : rect.x + rect.w - s
      const y = n > 1 ? rect.y + i * step : rect.y + (rect.h - s) / 2
      return box(x, y, s, s, { rotation: (left ? -1 : 1) * rr(rnd, 3, 7), frame: 'border' })
    })
  },

  'center-frame': ({ n, rect, gap }) => {
    const m = n - 1
    if (m <= 0) return [box(rect.x, rect.y, rect.w, rect.h, { frame: 'border' })]
    const t = Math.min((2 * (rect.w + rect.h)) / (m + 4), Math.min(rect.w, rect.h) * 0.3)
    const mx = rect.x + t / 2
    const my = rect.y + t / 2
    const pw = rect.w - t
    const ph = rect.h - t
    const L = 2 * (pw + ph)
    const pitch = L / m
    const s = Math.max(8, Math.min(t, pitch) - gap)
    const items: LayoutItem[] = [
      box(rect.x + t, rect.y + t, Math.max(1, rect.w - 2 * t), Math.max(1, rect.h - 2 * t), {
        frame: 'border',
      }),
    ]
    for (let k = 0; k < m; k++) {
      const u = (k + 0.5) * pitch
      let px: number
      let py: number
      if (u < pw) {
        px = mx + u
        py = my
      } else if (u < pw + ph) {
        px = mx + pw
        py = my + (u - pw)
      } else if (u < 2 * pw + ph) {
        px = mx + pw - (u - pw - ph)
        py = my + ph
      } else {
        px = mx
        py = my + ph - (u - 2 * pw - ph)
      }
      items.push(box(px - s / 2, py - s / 2, s, s, { frame: 'border' }))
    }
    return items
  },

  'symmetrical-center-frame': ({ n, rect, gap }) => {
    const m = n - 1
    const h = Math.floor(m / 2) // ring photos come in mirrored pairs
    const leftover = m - 2 * h
    const ring: LayoutItem[] = []
    let t = 0
    if (h > 0) {
      const c = clamp(Math.round((h * rect.w) / (rect.w + rect.h)), 1, h)
      const r = h - c
      t = Math.min(rect.w / c, rect.h / (r + 2), Math.min(rect.w, rect.h) * 0.34)
      const cw = rect.w / c
      for (let i = 0; i < c; i++) {
        const x = rect.x + i * cw + gap / 2
        ring.push(box(x, rect.y + gap / 2, cw - gap, t - gap, { frame: 'border' }))
        ring.push(box(x, rect.y + rect.h - t + gap / 2, cw - gap, t - gap, { frame: 'border' }))
      }
      if (r > 0) {
        const ch = (rect.h - 2 * t) / r
        for (let i = 0; i < r; i++) {
          const y = rect.y + t + i * ch + gap / 2
          ring.push(box(rect.x + gap / 2, y, t - gap, ch - gap, { frame: 'border' }))
          ring.push(box(rect.x + rect.w - t + gap / 2, y, t - gap, ch - gap, { frame: 'border' }))
        }
      }
    }
    const inner: Rect = {
      x: rect.x + t,
      y: rect.y + t,
      w: Math.max(1, rect.w - 2 * t),
      h: Math.max(1, rect.h - 2 * t),
    }
    const centre: LayoutItem[] =
      leftover === 0
        ? [box(inner.x, inner.y, inner.w, inner.h, { frame: 'border' })]
        : inner.w >= inner.h
          ? [
              box(inner.x, inner.y, (inner.w - gap) / 2, inner.h, { frame: 'border' }),
              box(inner.x + (inner.w + gap) / 2, inner.y, (inner.w - gap) / 2, inner.h, {
                frame: 'border',
              }),
            ]
          : [
              box(inner.x, inner.y, inner.w, (inner.h - gap) / 2, { frame: 'border' }),
              box(inner.x, inner.y + (inner.h + gap) / 2, inner.w, (inner.h - gap) / 2, {
                frame: 'border',
              }),
            ]
    return [...centre, ...ring]
  },

  'photo-hive': ({ n, rect, gap }) => {
    let bestCols = 1
    let bestSc = 0
    for (let cols = 1; cols <= n; cols++) {
      const rows = Math.ceil(n / cols)
      const bw = SQ3 * (cols + (rows > 1 ? 0.5 : 0))
      const bh = 2 + 1.5 * (rows - 1)
      const sc = Math.min(rect.w / bw, rect.h / bh)
      if (sc > bestSc) {
        bestSc = sc
        bestCols = cols
      }
    }
    const cells = Array.from({ length: n }, (_, i) => {
      const r = Math.floor(i / bestCols)
      const c = i % bestCols
      return { x: SQ3 * (c + (r % 2) / 2), y: 1.5 * r }
    })
    return hexItems(cells, rect, gap)
  },

  circle: ({ n, rect, gap }) => {
    const out: LayoutItem[] = []
    ringItems(
      n,
      Math.min(rect.w, rect.h),
      rect.x + rect.w / 2,
      rect.y + rect.h / 2,
      gap,
      out
    )
    return out
  },

  hexagon: ({ n, rect, gap }) => {
    const dirs = [
      [1, 0],
      [1, -1],
      [0, -1],
      [-1, 0],
      [-1, 1],
      [0, 1],
    ]
    const axial: { q: number; r: number }[] = [{ q: 0, r: 0 }]
    for (let k = 1; axial.length < n; k++) {
      let q = -k
      let r = k
      for (let i = 0; i < 6; i++) {
        for (let j = 0; j < k; j++) {
          axial.push({ q, r })
          q += dirs[i][0]
          r += dirs[i][1]
        }
      }
    }
    const cells = axial.slice(0, n).map(({ q, r }) => ({ x: SQ3 * (q + r / 2), y: 1.5 * r }))
    return hexItems(cells, rect, gap)
  },

  diamond: ({ n, rect, gap, rnd }) => {
    const cx = rect.x + rect.w / 2
    const cy = rect.y + rect.h / 2
    let d = Math.min(rect.w, rect.h)
    let cells: { x: number; y: number }[] = []
    for (; d >= 12; d *= 0.95) {
      const half = d / 2
      cells = []
      const maxA = Math.ceil(rect.w / half) + 1
      const maxB = Math.ceil(rect.h / half) + 1
      for (let a = -maxA; a <= maxA; a++) {
        for (let b = -maxB; b <= maxB; b++) {
          if (Math.abs(a + b) % 2 !== 0) continue
          const x = a * half
          const y = b * half
          if (Math.abs(x) + half <= rect.w / 2 + 0.01 && Math.abs(y) + half <= rect.h / 2 + 0.01) {
            cells.push({ x, y })
          }
        }
      }
      if (cells.length >= n) break
    }
    const dist = (c: { x: number; y: number }) =>
      Math.abs(c.x) / rect.w + Math.abs(c.y) / rect.h + rnd() * 1e-4
    cells.sort((a, b) => dist(a) - dist(b))
    while (cells.length < n) cells.push({ x: 0, y: 0 })
    const size = Math.max(8, d - gap)
    return cells
      .slice(0, n)
      .map((c) => box(cx + c.x - size / 2, cy + c.y - size / 2, size, size, { shape: 'diamond' }))
  },

  'side-by-side': ({ n, rect, gap }) => {
    const perRow = n <= 5 ? n : Math.ceil(n / Math.ceil(n / 5))
    const rows = Math.ceil(n / perRow)
    const base = Math.floor(n / rows)
    const extra = n - base * rows
    const rowH = (rect.h - gap * (rows - 1)) / rows
    const out: LayoutItem[] = []
    let y = rect.y
    for (let r = 0; r < rows; r++) {
      const count = base + (r < extra ? 1 : 0)
      const w = (rect.w - gap * (count - 1)) / count
      for (let c = 0; c < count; c++) out.push(box(rect.x + c * (w + gap), y, w, rowH))
      y += rowH + gap
    }
    return out
  },

  'photo-gallery': ({ n, rect, gap }) =>
    uniformGrid(n, rect, gap, 0.8).map((g) => box(g.x, g.y, g.w, g.h, { frame: 'gallery' })),

  'contact-sheet': ({ n, rect, gap }) =>
    uniformGrid(n, rect, gap, 1.2).map((g) =>
      box(g.x, g.y, g.w, g.h, { frame: 'contact', caption: true })
    ),

  polaroid: ({ n, rect, gap, rnd }) =>
    uniformGrid(n, rect, gap, 0.84).map((g) =>
      box(
        g.x + rr(rnd, -0.04, 0.04) * g.w,
        g.y + rr(rnd, -0.04, 0.04) * g.h,
        g.w,
        g.h,
        { frame: 'polaroid', rotation: rr(rnd, -7, 7) }
      )
    ),

  'postage-stamp': ({ n, rect, gap, rnd }) =>
    uniformGrid(n, rect, gap * 0.5, 0.8).map((g) =>
      box(g.x, g.y, g.w, g.h, { frame: 'stamp', rotation: rr(rnd, -2, 2) })
    ),

  'family-tree': ({ n, rect, gap }) => {
    const levels: number[] = []
    let rem = n
    for (let l = 0; rem > 0; l++) {
      const c = Math.min(2 ** l, rem)
      levels.push(c)
      rem -= c
    }
    const rowH = rect.h / levels.length
    const maxC = Math.max(...levels)
    const s = Math.max(16, Math.min(rowH * 0.7, rect.w / maxC - gap))
    const items: LayoutItem[] = []
    const links: [number, number][] = []
    let idx = 0
    levels.forEach((count, li) => {
      for (let j = 0; j < count; j++) {
        const cx = rect.x + ((j + 0.5) / count) * rect.w
        const cy = rect.y + (li + 0.5) * rowH
        items.push(box(cx - s / 2, cy - s / 2, s, s, { shape: 'circle' }))
        if (idx > 0) links.push([Math.floor((idx - 1) / 2), idx])
        idx++
      }
    })
    return { items, links }
  },

  'mood-board': ({ n, rect, gap, rnd }) => {
    const cols = clamp(Math.ceil(Math.sqrt((n * rect.w) / rect.h)), 1, n)
    const colW = (rect.w - gap * (cols - 1)) / cols
    const colAspects: { idx: number; a: number }[][] = Array.from({ length: cols }, () => [])
    const colH = Array<number>(cols).fill(0)
    for (let i = 0; i < n; i++) {
      let c = 0
      for (let k = 1; k < cols; k++) if (colH[k] < colH[c]) c = k
      const a = rr(rnd, 0.7, 1.6)
      colAspects[c].push({ idx: i, a })
      colH[c] += a * colW + gap
    }
    const out: LayoutItem[] = new Array(n)
    colAspects.forEach((list, c) => {
      if (list.length === 0) return
      const avail = rect.h - gap * (list.length - 1)
      const total = list.reduce((s, it) => s + it.a, 0)
      let y = rect.y
      list.forEach((it) => {
        const h = (avail * it.a) / total
        out[it.idx] = box(rect.x + c * (colW + gap), y, colW, h)
        y += h + gap
      })
    })
    return out
  },

  'photo-montage': ({ n, rect, rnd }) => {
    const items: LayoutItem[] = [box(rect.x, rect.y, rect.w, rect.h)]
    const rest = n - 1
    if (rest > 0) {
      const base = clamp(Math.sqrt((rect.w * rect.h) / rest) * 0.9, 50, Math.min(rect.w, rect.h) * 0.4)
      for (let i = 0; i < rest; i++) {
        const p = scatter(rect, base * rr(rnd, 0.8, 1.2), base * rr(rnd, 0.8, 1.2), rnd)
        items.push(box(p.x, p.y, p.w, p.h, { rotation: rr(rnd, -15, 15), frame: 'border' }))
      }
    }
    return items
  },

  random: (c) => {
    const keys = Object.keys(LAYOUTS).filter((k) => k !== 'random')
    return LAYOUTS[keys[Math.floor(c.rnd() * keys.length)]](c)
  },
}

function computeLayout(
  patternId: string,
  n: number,
  W: number,
  H: number,
  spacing: number,
  seed: number
): { items: LayoutItem[]; links: [number, number][] } {
  if (n === 0) return { items: [], links: [] }
  // Spacing doubles as the outer margin and the gap between photos (capped so it can't eat the canvas).
  const gap = clamp(spacing, 0, Math.min(W, H) * 0.12)
  const rect: Rect = { x: gap, y: gap, w: W - 2 * gap, h: H - 2 * gap }
  const fn = LAYOUTS[patternId] ?? LAYOUTS['regular-pile']
  const raw = fn({ n, W, H, gap, rect, rnd: createRng(seed) })
  const result: LayoutResult = Array.isArray(raw) ? { items: raw } : raw
  const items = result.items.slice(0, n)
  while (items.length < n) items.push(box(rect.x, rect.y, rect.w / 2, rect.h / 2))
  return { items, links: result.links ?? [] }
}

/* -------------------------------------------------------------------------- */
/*  Frames and shapes (shared by the DOM preview and the canvas export)        */
/* -------------------------------------------------------------------------- */

type Insets = { top: number; right: number; bottom: number; left: number }

function frameInsets(frame: Frame, w: number, h: number): Insets {
  const m = Math.min(w, h)
  switch (frame) {
    case 'border': {
      const b = Math.max(3, m * 0.03)
      return { top: b, right: b, bottom: b, left: b }
    }
    case 'polaroid': {
      const s = w * 0.07
      return { top: s, right: s, left: s, bottom: w * 0.22 }
    }
    case 'gallery': {
      const g = m * 0.09
      return { top: g, right: g, bottom: g, left: g }
    }
    case 'stamp': {
      const s = m * 0.07
      return { top: s, right: s, bottom: s, left: s }
    }
    case 'contact': {
      const pad = m * 0.04
      return { top: pad, right: pad, left: pad, bottom: clamp(h * 0.16, 14, 28) }
    }
    default:
      return { top: 0, right: 0, bottom: 0, left: 0 }
  }
}

const FRAME_STYLE: Record<
  Frame,
  { color: string; shadow: { blur: number; y: number; alpha: number } | null }
> = {
  none: { color: 'transparent', shadow: null },
  border: { color: '#ffffff', shadow: { blur: 8, y: 2, alpha: 0.35 } },
  polaroid: { color: '#ffffff', shadow: { blur: 10, y: 3, alpha: 0.4 } },
  gallery: { color: '#ffffff', shadow: { blur: 16, y: 5, alpha: 0.45 } },
  stamp: { color: '#ffffff', shadow: { blur: 6, y: 2, alpha: 0.35 } },
  contact: { color: '#f7f7f5', shadow: null },
}

const CLIP: Record<Shape, string | undefined> = {
  rect: undefined,
  circle: 'ellipse(50% 50% at 50% 50%)',
  hexagon: 'polygon(50% 0%, 100% 25%, 100% 75%, 50% 100%, 0% 75%, 0% 25%)',
  diamond: 'polygon(50% 0%, 100% 50%, 50% 100%, 0% 50%)',
}

const POLY: Record<'hexagon' | 'diamond', [number, number][]> = {
  hexagon: [
    [0.5, 0],
    [1, 0.25],
    [1, 0.75],
    [0.5, 1],
    [0, 0.75],
    [0, 0.25],
  ],
  diamond: [
    [0.5, 0],
    [1, 0.5],
    [0.5, 1],
    [0, 0.5],
  ],
}

function shapePath(ctx: CanvasRenderingContext2D, shape: Shape, x: number, y: number, w: number, h: number) {
  if (shape === 'rect') {
    ctx.rect(x, y, w, h)
  } else if (shape === 'circle') {
    ctx.ellipse(x + w / 2, y + h / 2, w / 2, h / 2, 0, 0, Math.PI * 2)
  } else {
    POLY[shape].forEach(([px, py], i) => {
      const fx = x + px * w
      const fy = y + py * h
      if (i === 0) ctx.moveTo(fx, fy)
      else ctx.lineTo(fx, fy)
    })
    ctx.closePath()
  }
}

function drawCover(ctx: CanvasRenderingContext2D, img: HTMLImageElement, x: number, y: number, w: number, h: number) {
  const ir = img.naturalWidth / img.naturalHeight
  const br = w / h
  let sx = 0
  let sy = 0
  let sw = img.naturalWidth
  let sh = img.naturalHeight
  if (ir > br) {
    sw = sh * br
    sx = (img.naturalWidth - sw) / 2
  } else {
    sh = sw / br
    sy = (img.naturalHeight - sh) / 2
  }
  ctx.drawImage(img, sx, sy, sw, sh, x, y, w, h)
}

function fitText(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string {
  if (ctx.measureText(text).width <= maxWidth) return text
  let t = text
  while (t.length > 1 && ctx.measureText(t + '…').width > maxWidth) t = t.slice(0, -1)
  return t + '…'
}

function drawPhoto(
  ctx: CanvasRenderingContext2D,
  cp: CollagePhoto,
  img: HTMLImageElement | undefined,
  name: string
) {
  const { width: w, height: h } = cp
  const ins = frameInsets(cp.frame, w, h)
  const fs = FRAME_STYLE[cp.frame]
  ctx.save()
  ctx.translate(cp.x + w / 2, cp.y + h / 2)
  ctx.rotate((cp.rotation * Math.PI) / 180)
  ctx.translate(-w / 2, -h / 2)

  if (cp.frame !== 'none') {
    ctx.save()
    if (fs.shadow) {
      ctx.shadowColor = `rgba(0,0,0,${fs.shadow.alpha})`
      ctx.shadowBlur = fs.shadow.blur
      ctx.shadowOffsetY = fs.shadow.y
    }
    ctx.fillStyle = fs.color
    ctx.fillRect(0, 0, w, h)
    ctx.restore()
  }

  const ix = ins.left
  const iy = ins.top
  const iw = Math.max(1, w - ins.left - ins.right)
  const ih = Math.max(1, h - ins.top - ins.bottom)
  ctx.save()
  ctx.beginPath()
  shapePath(ctx, cp.shape, ix, iy, iw, ih)
  ctx.clip()
  if (img) {
    drawCover(ctx, img, ix, iy, iw, ih)
  } else {
    ctx.fillStyle = '#cccccc'
    ctx.fillRect(ix, iy, iw, ih)
  }
  ctx.restore()

  if (cp.caption && ins.bottom > 0) {
    const size = clamp(ins.bottom * 0.5, 9, 14)
    ctx.fillStyle = '#333333'
    ctx.font = `${size}px sans-serif`
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.fillText(fitText(ctx, name, w - 8), w / 2, h - ins.bottom / 2)
  }
  if (cp.frame === 'stamp') {
    ctx.setLineDash([6, 4])
    ctx.strokeStyle = 'rgba(0,0,0,0.35)'
    ctx.lineWidth = 2
    ctx.strokeRect(5, 5, w - 10, h - 10)
  }
  ctx.restore()
}

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image()
    img.crossOrigin = 'anonymous'
    img.onload = () => resolve(img)
    img.onerror = () => reject(new Error(`Could not load ${src}`))
    img.src = src
  })
}

/* -------------------------------------------------------------------------- */
/*  Small number input that commits on blur / Enter (no re-layout per keystroke) */
/* -------------------------------------------------------------------------- */

function NumberField({
  label,
  value,
  min,
  max,
  onCommit,
}: {
  label: string
  value: number
  min: number
  max: number
  onCommit: (v: number) => void
}) {
  const [draft, setDraft] = useState(String(value))
  useEffect(() => setDraft(String(value)), [value])
  const commit = () => {
    const parsed = Number(draft)
    const next = Number.isFinite(parsed) && draft.trim() !== '' ? clamp(Math.round(parsed), min, max) : value
    setDraft(String(next))
    if (next !== value) onCommit(next)
  }
  return (
    <div className="collage-field">
      <label>{label}</label>
      <input
        type="number"
        min={min}
        max={max}
        value={draft}
        onChange={(event) => setDraft(event.currentTarget.value)}
        onBlur={commit}
        onKeyDown={(event) => {
          if (event.key === 'Enter') event.currentTarget.blur()
        }}
        aria-label={label}
      />
    </div>
  )
}

/* -------------------------------------------------------------------------- */
/*  Component                                                                 */
/* -------------------------------------------------------------------------- */

type DragState = { id: number; startX: number; startY: number; origX: number; origY: number }

export function CollageEditor({ photos, onClose, onAddPhotos, settingsByPhoto, cropAppliedByPhoto }: Props) {
  const stageRef = useRef<HTMLElement>(null)
  const dragRef = useRef<DragState | null>(null)

  const [patternId, setPatternId] = useState<string>('regular-pile')
  const [selectedPhotoId, setSelectedPhotoId] = useState<number | null>(null)
  const [canvasWidth, setCanvasWidth] = useState(1200)
  const [canvasHeight, setCanvasHeight] = useState(1200)
  const [paperSizeId, setPaperSizeId] = useState('custom')
  const [orientation, setOrientation] = useState<'portrait' | 'landscape'>('portrait')
  const [backgroundColor, setBackgroundColor] = useState('#ffffff')
  const [spacing, setSpacing] = useState(20)
  const [seed, setSeed] = useState(() => Math.floor(Math.random() * 2 ** 31))
  const [scale, setScale] = useState(1)
  const [exportFormat, setExportFormat] = useState<'png' | 'jpeg'>('png')
  const [exporting, setExporting] = useState(false)
  const [collagePhotos, setCollagePhotos] = useState<CollagePhoto[]>([])
  const [links, setLinks] = useState<[number, number][]>([])

  /* ----- edited copies of the photos (adjustments + crop from the main editor) ----- */

  // photo id -> blob URL of a small edited preview. Photos with no edits are not listed and use their original URL.
  const [processedUrls, setProcessedUrls] = useState<Record<number, string>>({})
  const processedUrlsRef = useRef<Record<number, string>>({})
  const photosRef = useRef(photos)
  photosRef.current = photos

  const handlePaperSizeChange = (id: string) => {
    setPaperSizeId(id)
    const option = PAPER_SIZE_OPTIONS.find((item) => item.id === id)
    if (!option) return
    const width = paperSizePixels(option.widthMm)
    const height = paperSizePixels(option.heightMm)
    if (orientation === 'portrait') {
      setCanvasWidth(Math.min(width, height))
      setCanvasHeight(Math.max(width, height))
    } else {
      setCanvasWidth(Math.max(width, height))
      setCanvasHeight(Math.min(width, height))
    }
  }

  const handleOrientationChange = (next: 'portrait' | 'landscape') => {
    if (next !== orientation) {
      setCanvasWidth(canvasHeight)
      setCanvasHeight(canvasWidth)
      setOrientation(next)
    }
  }

  const pattern = useMemo(() => PATTERN_OPTIONS.find((p) => p.id === patternId)!, [patternId])
  const photoMap = useMemo(() => new Map(photos.map((p) => [p.id, p])), [photos])
  const cpMap = useMemo(() => new Map(collagePhotos.map((c) => [c.id, c])), [collagePhotos])

  // Keyed on the photo ids (not the array) so finished thumbnails in the parent don't restart the work.
  const photoKey = photos.map((p) => p.id).join(',')

  /**
   * Builds an edited (adjusted + cropped) JPEG blob URL for one photo, scaled so its longest side is at most `maxSide`.
   * Returns null when the photo has no edits (the original file should be used) or if processing fails.
   * The caller owns the returned URL and must revoke it.
   */
  const makeEditedUrl = useCallback(
    async (p: Photo, maxSide: number): Promise<string | null> => {
      const settings = settingsByPhoto[p.id]
      const crop = cropAppliedByPhoto[p.id] ?? null
      const adjusted = !!settings && buildAdjustmentOperations(settings).length > 0
      if (!adjusted && !crop) return null

      const canvases: HTMLCanvasElement[] = []
      try {
        const img = await loadImage(p.url)
        const nw = img.naturalWidth || img.width
        const nh = img.naturalHeight || img.height
        const s = Math.min(1, maxSide / Math.max(nw, nh))
        const scaled = document.createElement('canvas')
        canvases.push(scaled)
        scaled.width = Math.max(1, Math.round(nw * s))
        scaled.height = Math.max(1, Math.round(nh * s))
        const sctx = scaled.getContext('2d')
        if (!sctx) return null
        sctx.imageSmoothingQuality = 'high'
        sctx.drawImage(img, 0, 0, scaled.width, scaled.height)

        const processed = adjusted
          ? await renderProcessedImageAsync(scaled, settings, { channel: 'export' })
          : scaled
        canvases.push(processed)
        const cropped = crop ? await createCroppedCanvas(processed, crop) : processed
        canvases.push(cropped)

        const blob = await new Promise<Blob | null>((resolve) => cropped.toBlob(resolve, 'image/jpeg', 0.92))
        return blob ? URL.createObjectURL(blob) : null
      } catch {
        return null
      } finally {
        new Set(canvases).forEach((canvas) => {
          canvas.width = 0
          canvas.height = 0
        })
      }
    },
    [settingsByPhoto, cropAppliedByPhoto]
  )

  // Small edited previews, built one at a time shortly after the editor opens (so the window paints first).
  useEffect(() => {
    let cancelled = false
    const timer = window.setTimeout(async () => {
      const list = photosRef.current
      const live = new Set(list.map((p) => p.id))

      // Drop previews of photos that were removed.
      let removed = false
      for (const key of Object.keys(processedUrlsRef.current)) {
        const id = Number(key)
        if (!live.has(id)) {
          URL.revokeObjectURL(processedUrlsRef.current[id])
          delete processedUrlsRef.current[id]
          removed = true
        }
      }
      if (removed) setProcessedUrls({ ...processedUrlsRef.current })

      for (const p of list) {
        if (cancelled) return
        const url = await makeEditedUrl(p, MAX_PREVIEW_SRC)
        if (cancelled) {
          if (url) URL.revokeObjectURL(url)
          return
        }
        const old = processedUrlsRef.current[p.id]
        if (!url && !old) continue // nothing edited, nothing to update
        if (url) processedUrlsRef.current[p.id] = url
        else delete processedUrlsRef.current[p.id]
        setProcessedUrls({ ...processedUrlsRef.current })
        if (old) setTimeout(() => URL.revokeObjectURL(old), 1000)
        await new Promise((resolve) => setTimeout(resolve, 0)) // let the UI breathe between photos
      }
    }, 100)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [photoKey, settingsByPhoto, cropAppliedByPhoto, makeEditedUrl])

  // Free every preview copy when the collage editor closes.
  useEffect(
    () => () => {
      Object.values(processedUrlsRef.current).forEach((url) => URL.revokeObjectURL(url))
      processedUrlsRef.current = {}
      setProcessedUrls({})
    },
    []
  )

  // Re-layout only when the set of photos (by id), canvas, spacing, pattern or seed changes.
  useEffect(() => {
    const baseIds = photos.map((p) => p.id)
    // Shuffle photo assignment using the same seed so it is reproducible.
    const rng = createRng(seed ^ 0xdeadbeef) // separate sub-seed so layout & photo order don't correlate
    const ids = [...baseIds]
    for (let i = ids.length - 1; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1))
      ;[ids[i], ids[j]] = [ids[j], ids[i]]
    }
    const { items, links: idxLinks } = computeLayout(
      patternId,
      ids.length,
      canvasWidth,
      canvasHeight,
      spacing,
      seed
    )
    setCollagePhotos(ids.map((id: number, i: number) => ({ ...items[i], id, zIndex: i + 1 })))
    setLinks(idxLinks.map(([a, b]) => [ids[a], ids[b]]))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [photoKey, patternId, canvasWidth, canvasHeight, spacing, seed])

  // Scale the canvas down to fit the stage; drag deltas are divided by this scale.
  useEffect(() => {
    const el = stageRef.current
    if (!el) return
    const update = () => {
      const pad = 32
      const sw = el.clientWidth - pad
      const sh = el.clientHeight - pad
      if (sw > 0 && sh > 0) setScale(clamp(Math.min(1, sw / canvasWidth, sh / canvasHeight), 0.05, 1))
    }
    const ro = new ResizeObserver(update)
    ro.observe(el)
    update()
    return () => ro.disconnect()
  }, [canvasWidth, canvasHeight])

  const handleAddPhotos = useCallback(() => {
    const input = document.createElement('input')
    input.type = 'file'
    input.accept = 'image/jpeg,image/png,image/bmp,image/tiff,image/gif,image/webp'
    input.multiple = true
    input.onchange = (event) => {
      const files = Array.from((event.target as HTMLInputElement).files ?? [])
      if (files.length > 0) onAddPhotos?.(files)
    }
    input.click()
  }, [onAddPhotos])

  const handleShuffle = useCallback(() => {
    setSeed(Math.floor(Math.random() * 2 ** 31))
  }, [])

  const handleExport = useCallback(async () => {
    setExporting(true)
    try {
      const canvas = document.createElement('canvas')
      canvas.width = canvasWidth
      canvas.height = canvasHeight
      const ctx = canvas.getContext('2d')
      if (!ctx) throw new Error('Canvas is not supported')
      ctx.fillStyle = backgroundColor
      ctx.fillRect(0, 0, canvasWidth, canvasHeight)

      // Full-quality edited copy for each photo, built one at a time so memory stays low.
      // Photos without edits use the original file.
      const images = new Map<number, HTMLImageElement>()
      for (const p of photos) {
        const full = await makeEditedUrl(p, MAX_COLLAGE_SRC)
        try {
          images.set(p.id, await loadImage(full ?? p.url))
        } catch {
          /* leave a grey placeholder */
        } finally {
          if (full) setTimeout(() => URL.revokeObjectURL(full), 1000)
        }
      }

      // Family-tree connectors go underneath the photos.
      ctx.strokeStyle = '#888888'
      ctx.lineWidth = 3
      links.forEach(([a, b]) => {
        const pa = cpMap.get(a)
        const pb = cpMap.get(b)
        if (!pa || !pb) return
        ctx.beginPath()
        ctx.moveTo(pa.x + pa.width / 2, pa.y + pa.height)
        ctx.lineTo(pb.x + pb.width / 2, pb.y)
        ctx.stroke()
      })

      ;[...collagePhotos]
        .sort((a, b) => a.zIndex - b.zIndex)
        .forEach((cp) => drawPhoto(ctx, cp, images.get(cp.id), photoMap.get(cp.id)?.name ?? ''))

      const mime = exportFormat === 'png' ? 'image/png' : 'image/jpeg'
      const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, mime, 0.92))
      if (!blob) throw new Error('Could not encode the image')
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = `collage-${formatDateTimeForFilename()}.${exportFormat === 'png' ? 'png' : 'jpg'}`
      a.click()
      setTimeout(() => URL.revokeObjectURL(url), 1000)
    } catch (err) {
      console.error('Export failed:', err)
      window.alert('Export failed. If the photos come from another origin, they need CORS headers to be exported.')
    } finally {
      setExporting(false)
    }
  }, [canvasWidth, canvasHeight, backgroundColor, photos, photoMap, links, cpMap, collagePhotos, exportFormat, makeEditedUrl])

  /* ----- dragging (pointer capture: no window listeners to leak) ----- */

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>, cp: CollagePhoto) => {
    e.preventDefault()
    e.currentTarget.setPointerCapture(e.pointerId)
    dragRef.current = { id: cp.id, startX: e.clientX, startY: e.clientY, origX: cp.x, origY: cp.y }
    setSelectedPhotoId(cp.id)
    setCollagePhotos((prev) => {
      const top = Math.max(...prev.map((p) => p.zIndex)) + 1
      return prev.map((p) => (p.id === cp.id ? { ...p, zIndex: top } : p))
    })
  }

  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>, cp: CollagePhoto) => {
    const d = dragRef.current
    if (!d || d.id !== cp.id) return
    const dx = (e.clientX - d.startX) / scale
    const dy = (e.clientY - d.startY) / scale
    setCollagePhotos((prev) =>
      prev.map((p) =>
        p.id === cp.id
          ? {
              ...p,
              x: clamp(d.origX + dx, 0, Math.max(0, canvasWidth - p.width)),
              y: clamp(d.origY + dy, 0, Math.max(0, canvasHeight - p.height)),
            }
          : p
      )
    )
  }

  const onPointerUp = () => {
    dragRef.current = null
  }

  /* ----- selected photo controls ----- */

  const selected = selectedPhotoId === null ? null : (cpMap.get(selectedPhotoId) ?? null)

  const updateSelected = (fn: (cp: CollagePhoto) => CollagePhoto) => {
    if (selectedPhotoId === null) return
    setCollagePhotos((prev) => prev.map((p) => (p.id === selectedPhotoId ? fn(p) : p)))
  }

  const resizeSelected = (factor: number) =>
    updateSelected((cp) => {
      const w = clamp(cp.width * factor, 20, canvasWidth)
      const h = clamp(cp.height * factor, 20, canvasHeight)
      return {
        ...cp,
        width: w,
        height: h,
        x: clamp(cp.x + (cp.width - w) / 2, 0, Math.max(0, canvasWidth - w)),
        y: clamp(cp.y + (cp.height - h) / 2, 0, Math.max(0, canvasHeight - h)),
      }
    })

  return (
    <div className="collage-editor">
      <header className="collage-header">
        <button className="collage-button collage-button--icon" title="Close" aria-label="Close Collage Editor" onClick={onClose}>
          ✕
        </button>
        <h1 className="collage-title">Collage Editor</h1>
        <div className="collage-toolbar">
          <button className="collage-button" title="Add Photos" aria-label="Add Photos" onClick={handleAddPhotos}>
            + Photos
          </button>
          <div className="collage-toolbar-sep" />
          <label className="collage-toolbar-label" htmlFor="collage-fmt">Format</label>
          <select
            id="collage-fmt"
            className="collage-select collage-select--sm"
            value={exportFormat}
            onChange={(event) => setExportFormat(event.currentTarget.value as 'png' | 'jpeg')}
            aria-label="Export format"
          >
            <option value="png">PNG</option>
            <option value="jpeg">JPEG</option>
          </select>
          <button
            className="collage-button collage-button--primary"
            title="Export"
            aria-label="Export Collage"
            onClick={handleExport}
            disabled={exporting || photos.length === 0}
          >
            {exporting ? 'Exporting…' : '⬇ Export'}
          </button>
        </div>
      </header>

      <div className="collage-body">
        <aside className="collage-sidebar">
          {/* Layout section */}
          <div className="collage-panel">
            <h2 className="collage-panel-title">Layout</h2>
            <div className="collage-field">
              <label>Pattern</label>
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
            </div>
            <button className="collage-button collage-button--full" title="Shuffle layout and pictures" aria-label="Shuffle Collage" onClick={handleShuffle}>
              🔀 Shuffle Layout &amp; Photos
            </button>
          </div>

          {/* Canvas section */}
          <div className="collage-panel">
            <h2 className="collage-panel-title">Canvas</h2>
            <div className="collage-field">
              <label>Paper size</label>
              <select
                className="collage-select"
                value={paperSizeId}
                onChange={(event) => handlePaperSizeChange(event.currentTarget.value)}
                aria-label="Paper size"
              >
                <option value="custom">Custom</option>
                {PAPER_SIZE_OPTIONS.map((option) => (
                  <option key={option.id} value={option.id}>
                    {option.label}
                  </option>
                ))}
              </select>
            </div>
            <div className="collage-field">
              <label>Orientation</label>
              <select
                className="collage-select"
                value={orientation}
                onChange={(event) => handleOrientationChange(event.currentTarget.value as 'portrait' | 'landscape')}
                aria-label="Canvas orientation"
              >
                <option value="portrait">Portrait</option>
                <option value="landscape">Landscape</option>
              </select>
            </div>
            <div className="collage-row">
              <NumberField
                label="Width (px)"
                value={canvasWidth}
                min={100}
                max={8000}
                onCommit={(value) => {
                  setCanvasWidth(value)
                  setPaperSizeId('custom')
                }}
              />
              <NumberField
                label="Height (px)"
                value={canvasHeight}
                min={100}
                max={8000}
                onCommit={(value) => {
                  setCanvasHeight(value)
                  setPaperSizeId('custom')
                }}
              />
            </div>
            <div className="collage-field">
              <label>Background colour</label>
              <input
                type="color"
                value={backgroundColor}
                onChange={(event) => setBackgroundColor(event.currentTarget.value)}
                aria-label="Background colour"
                className="collage-color-input"
              />
            </div>
            <NumberField label="Spacing (px)" value={spacing} min={0} max={200} onCommit={setSpacing} />
          </div>

          {selected && (
            <div className="collage-panel">
              <h2 className="collage-panel-title">Selected Photo</h2>
              <div className="collage-field">
                <label>Rotation ({Math.round(selected.rotation)}°)</label>
                <input
                  type="range"
                  min={-180}
                  max={180}
                  value={selected.rotation}
                  onChange={(event) => {
                    const rotation = Number(event.currentTarget.value)
                    updateSelected((cp) => ({ ...cp, rotation }))
                  }}
                  aria-label="Rotation"
                />
              </div>
              <div className="collage-field">
                <label>Size</label>
                <div className="collage-btn-row">
                  <button className="collage-button collage-button--half" onClick={() => resizeSelected(0.9)} aria-label="Make smaller">
                    − Smaller
                  </button>
                  <button className="collage-button collage-button--half" onClick={() => resizeSelected(1.1)} aria-label="Make larger">
                    + Larger
                  </button>
                </div>
              </div>
            </div>
          )}
        </aside>

        <main
          ref={stageRef}
          className="collage-stage"
          style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', overflow: 'hidden' }}
        >
          <div style={{ width: canvasWidth * scale, height: canvasHeight * scale, flex: '0 0 auto' }}>
            <div
              className="collage-canvas"
              style={{
                position: 'relative',
                overflow: 'hidden',
                width: canvasWidth,
                height: canvasHeight,
                backgroundColor,
                transform: `scale(${scale})`,
                transformOrigin: 'top left',
              }}
              onPointerDown={(event) => {
                if (event.target === event.currentTarget) setSelectedPhotoId(null)
              }}
            >
              {links.length > 0 && (
                <svg
                  width={canvasWidth}
                  height={canvasHeight}
                  style={{ position: 'absolute', left: 0, top: 0, pointerEvents: 'none', zIndex: 0 }}
                >
                  {links.map(([a, b]) => {
                    const pa = cpMap.get(a)
                    const pb = cpMap.get(b)
                    if (!pa || !pb) return null
                    return (
                      <line
                        key={`${a}-${b}`}
                        x1={pa.x + pa.width / 2}
                        y1={pa.y + pa.height}
                        x2={pb.x + pb.width / 2}
                        y2={pb.y}
                        stroke="#888888"
                        strokeWidth={3}
                      />
                    )
                  })}
                </svg>
              )}

              {collagePhotos.map((cp) => {
                const photo = photoMap.get(cp.id)
                if (!photo) return null
                const isSelected = selectedPhotoId === cp.id
                const ins = frameInsets(cp.frame, cp.width, cp.height)
                const fs = FRAME_STYLE[cp.frame]
                const shadows: string[] = []
                if (fs.shadow) shadows.push(`0 ${fs.shadow.y}px ${fs.shadow.blur}px rgba(0,0,0,${fs.shadow.alpha})`)
                if (isSelected) shadows.push('0 0 0 3px #3b82f6')
                return (
                  <div
                    key={cp.id}
                    className={`collage-photo ${isSelected ? 'selected' : ''}`}
                    style={{
                      position: 'absolute',
                      boxSizing: 'border-box',
                      left: cp.x,
                      top: cp.y,
                      width: cp.width,
                      height: cp.height,
                      transform: `rotate(${cp.rotation}deg)`,
                      zIndex: cp.zIndex,
                      background: fs.color,
                      padding: `${ins.top}px ${ins.right}px ${ins.bottom}px ${ins.left}px`,
                      boxShadow: shadows.length ? shadows.join(', ') : undefined,
                      clipPath: CLIP[cp.shape],
                      outline: cp.frame === 'stamp' ? '2px dashed rgba(0,0,0,0.35)' : undefined,
                      outlineOffset: cp.frame === 'stamp' ? -6 : undefined,
                      cursor: 'grab',
                      touchAction: 'none',
                      userSelect: 'none',
                    }}
                    onPointerDown={(e) => onPointerDown(e, cp)}
                    onPointerMove={(e) => onPointerMove(e, cp)}
                    onPointerUp={onPointerUp}
                    onPointerCancel={onPointerUp}
                    title={photo.name}
                  >
                    <img
                      src={processedUrls[cp.id] ?? photo.url}
                      alt={photo.name}
                      className="collage-photo-img"
                      draggable={false}
                      style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block', pointerEvents: 'none' }}
                    />
                    {cp.caption && (
                      <div
                        style={{
                          position: 'absolute',
                          left: 4,
                          right: 4,
                          bottom: 0,
                          height: ins.bottom,
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                          fontSize: clamp(ins.bottom * 0.5, 9, 14),
                          color: '#333333',
                          whiteSpace: 'nowrap',
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          pointerEvents: 'none',
                        }}
                      >
                        {photo.name}
                      </div>
                    )}
                  </div>
                )
              })}
            </div>
          </div>
        </main>
      </div>

      <footer className="collage-footer">
        <span className="collage-status">
          {photos.length} photo{photos.length === 1 ? '' : 's'} &bull; Pattern: {pattern.label} &bull; Zoom{' '}
          {Math.round(scale * 100)}%
        </span>
      </footer>
    </div>
  )
}