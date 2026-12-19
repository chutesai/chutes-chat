import { describe, expect, it } from 'vitest'
import { shouldFollowContainerResize } from './containerResizeFollow'

// A 2000px transcript in a 390px-wide phone viewport. The composer starts
// one line tall; each new line of input takes 24px from the list.
const WIDTH = 390
const CONTENT = 2000
// Whether the user is holding a reading position (vs. the follow having
// placed the view).
const READING = true
const FOLLOWING = false
const box = (scrollTop: number, clientHeight: number, clientWidth = WIDTH) => ({
  scrollTop,
  scrollHeight: CONTENT,
  clientHeight,
  clientWidth,
})

describe('shouldFollowContainerResize', () => {
  it('keeps a pinned tail visible when the composer grows', () => {
    // Was at the bottom of a 600px list (scrollTop 1400); the composer took 24px.
    expect(shouldFollowContainerResize({ width: WIDTH, height: 600 }, box(1400, 576), READING)).toBe(true)
  })

  it('leaves the reading position alone inside the near-bottom zone', () => {
    // 60px above the bottom: close enough to re-arm the follow, but the user
    // is reading, and snapping would jump the view 84px to the reroll row.
    expect(shouldFollowContainerResize({ width: WIDTH, height: 600 }, box(1340, 576), READING)).toBe(false)
  })

  it('leaves a restored mid-chat position alone when typing starts', () => {
    expect(shouldFollowContainerResize({ width: WIDTH, height: 600 }, box(500, 576), READING)).toBe(false)
    // Keyboard opening on a resizes-content browser: a 300px shrink.
    expect(shouldFollowContainerResize({ width: WIDTH, height: 600 }, box(500, 300), READING)).toBe(false)
  })

  it('keeps following a view the follow itself left short of the bottom', () => {
    // The post-stream glide deadline cut it off 16px short; nobody has
    // scrolled since, so the view is still following, not reading.
    expect(shouldFollowContainerResize({ width: WIDTH, height: 600 }, box(1384, 576), FOLLOWING)).toBe(true)
    // Same geometry, but a position the user is holding stays put.
    expect(shouldFollowContainerResize({ width: WIDTH, height: 600 }, box(1384, 576), READING)).toBe(false)
  })

  it('follows a grow that clamped the view at the bottom', () => {
    // Keyboard closing: the list grows 300px, scrollTop is clamped to the new max.
    expect(shouldFollowContainerResize({ width: WIDTH, height: 300 }, box(1400, 600), READING)).toBe(true)
  })

  it('does not follow a grow that revealed content below a reading position', () => {
    expect(shouldFollowContainerResize({ width: WIDTH, height: 300 }, box(500, 600), READING)).toBe(false)
  })

  it('tolerates sub-pixel scroll positions at the bottom', () => {
    expect(shouldFollowContainerResize({ width: WIDTH, height: 600 }, box(1399.4, 576), READING)).toBe(true)
  })

  it('keeps following the armed flag when the width changes or on the first tick', () => {
    // Rotation / sidebar toggle reflows the content: no pre-resize position.
    expect(shouldFollowContainerResize({ width: WIDTH, height: 600 }, box(500, 400, 844), READING)).toBe(true)
    expect(shouldFollowContainerResize(null, box(500, 600), READING)).toBe(true)
  })
})
