import { describe, expect, it } from 'vitest'
import { coverUpscale, FULL_IMAGE_UPSCALE_LIMIT, THUMBNAIL_MAX_SIDE } from './media'

describe('coverUpscale', () => {
  it('is the larger side ratio in device pixels (object-cover fills both sides)', () => {
    expect(coverUpscale({ width: 384, height: 384 }, { width: 256, height: 256 }, 2)).toBe(3)
    // A wide thumbnail in a square cell: the short side decides.
    expect(coverUpscale({ width: 144, height: 144 }, { width: 512, height: 288 }, 2)).toBe(1)
    expect(coverUpscale({ width: 200, height: 100 }, { width: 400, height: 400 }, 1)).toBe(0.5)
  })

  it('is 0 while a size is unknown, and treats a missing pixel ratio as 1', () => {
    expect(coverUpscale({ width: 0, height: 0 }, { width: 256, height: 256 }, 2)).toBe(0)
    expect(coverUpscale({ width: 384, height: 384 }, { width: 0, height: 0 }, 2)).toBe(0)
    expect(coverUpscale({ width: 512, height: 512 }, { width: 256, height: 256 }, 0)).toBe(2)
  })

  it('leaves a 512 px thumbnail in a small grid cell at 2× alone', () => {
    expect(THUMBNAIL_MAX_SIDE).toBe(512)
    expect(coverUpscale({ width: 144, height: 144 }, { width: THUMBNAIL_MAX_SIDE, height: THUMBNAIL_MAX_SIDE }, 2)).toBeLessThanOrEqual(FULL_IMAGE_UPSCALE_LIMIT)
  })
})
