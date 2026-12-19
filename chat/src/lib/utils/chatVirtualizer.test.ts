import { afterEach, describe, expect, it, vi } from 'vitest'
import { Virtualizer } from '@tanstack/react-virtual'
import { settleVirtualRowSize } from './chatVirtualizer'

describe('settleVirtualRowSize', () => {
  afterEach(() => {
    document.body.replaceChildren()
  })

  it('repairs a stale row size even while TanStack considers the list scrolling', () => {
    const container = document.createElement('div')
    const row = document.createElement('div')
    row.setAttribute('data-index', '0')
    container.append(row)
    document.body.append(container)

    Object.defineProperty(row, 'offsetHeight', {
      configurable: true,
      value: 120,
    })

    const virtualizer = new Virtualizer<HTMLDivElement, HTMLElement>({
      count: 1,
      getScrollElement: () => container,
      estimateSize: () => 400,
      getItemKey: (index) => `row-${index}`,
      scrollToFn: vi.fn(),
      observeElementRect: (_instance, callback) => {
        callback({ width: 320, height: 240 })
        return () => undefined
      },
      observeElementOffset: (_instance, callback) => {
        callback(0, false)
        return () => undefined
      },
    })

    const cleanup = virtualizer._didMount()
    virtualizer._willUpdate()
    expect(virtualizer.getTotalSize()).toBe(400)

    // The stream-end race: measureElement does not synchronously read the
    // mounted row during an active scroll.
    virtualizer.isScrolling = true
    virtualizer.measureElement(row)
    expect(virtualizer.getTotalSize()).toBe(400)

    expect(settleVirtualRowSize(virtualizer, row, 0)).toBe(true)
    expect(virtualizer.getTotalSize()).toBe(120)
    cleanup()
  })

  it('does nothing when the row is unavailable', () => {
    const resizeItem = vi.fn()

    expect(settleVirtualRowSize({ resizeItem }, null, 0)).toBe(false)
    expect(settleVirtualRowSize({ resizeItem }, { offsetHeight: 120 }, -1)).toBe(false)
    expect(resizeItem).not.toHaveBeenCalled()
  })
})
