import { describe, expect, it } from 'vitest'
import { cleanFilename, safeDownloadName } from './download-name'

const RLO = '\u202E'

describe('safeDownloadName', () => {
  it('removes bidi overrides so the real extension shows, and forces the right one', () => {
    // Displays as "invoiceexe.pdf" with the override; it's really an .exe.
    const name = safeDownloadName(`invoice${RLO}fdp.exe`, { kind: 'pdf', mime: 'application/pdf' })
    expect(name).toBe('invoicefdp.exe.pdf')
    expect(safeDownloadName(`photo${RLO}gnp.exe`, { kind: 'image', mime: 'image/png' })).toBe('photognp.exe.png')
    for (const mark of ['\u200E', '\u200F', '\u061C', '\u202A', '\u202B', '\u202C', '\u202D', '\u2066', '\u2067', '\u2068', '\u2069', '\u200B', '\uFEFF']) {
      expect(safeDownloadName(`a${mark}b.txt`, { kind: 'text', mime: 'text/plain' })).toBe('ab.txt')
    }
  })

  it('strips control characters and replaces separators and reserved characters', () => {
    expect(cleanFilename('a\u0000b\u0007c\u001Fd\u007Fe\u0085f')).toBe('abcdef')
    expect(cleanFilename('../../etc/passwd')).toBe('_.._etc_passwd')
    expect(cleanFilename('..\\..\\boot.ini')).toBe('_.._boot.ini')
    expect(cleanFilename('a:b*c?d"e<f>g|h')).toBe('a_b_c_d_e_f_g_h')
    expect(cleanFilename('line\nbreak\ttab')).toBe('line break tab')
  })

  it('trims dots and spaces at both ends and defuses Windows device names', () => {
    expect(cleanFilename('  .hidden ')).toBe('hidden')
    expect(cleanFilename('report.pdf. . ')).toBe('report.pdf')
    expect(safeDownloadName('CON', { kind: 'text', mime: 'text/plain' })).toBe('_CON.txt')
    expect(safeDownloadName('nul.txt', { kind: 'text', mime: 'text/plain' })).toBe('_nul.txt')
    expect(safeDownloadName('com1.png', { kind: 'image', mime: 'image/png' })).toBe('_com1.png')
  })

  it('forces the extension from the kind and MIME type', () => {
    expect(safeDownloadName('photo.jpg', { kind: 'image', mime: 'image/jpeg' })).toBe('photo.jpg')
    expect(safeDownloadName('photo.JPEG', { kind: 'image', mime: 'image/jpeg' })).toBe('photo.JPEG')
    expect(safeDownloadName('photo', { kind: 'image', mime: 'image/webp' })).toBe('photo.webp')
    expect(safeDownloadName('photo.svg', { kind: 'image', mime: 'image/svg+xml' })).toBe('photo.svg.png')
    expect(safeDownloadName('page.html', { kind: 'image', mime: 'image/png' })).toBe('page.html.png')
    expect(safeDownloadName('paper.pdf', { kind: 'pdf', mime: 'application/pdf' })).toBe('paper.pdf')
    expect(safeDownloadName('paper', { kind: 'pdf' })).toBe('paper.pdf')
    expect(safeDownloadName('notes.md', { kind: 'text', mime: 'text/markdown' })).toBe('notes.md')
    expect(safeDownloadName('data.csv', { kind: 'text', mime: 'text/csv' })).toBe('data.csv')
    expect(safeDownloadName('script.js', { kind: 'text', mime: 'text/plain' })).toBe('script.js.txt')
    expect(safeDownloadName('run.bat', { kind: 'text', mime: 'text/plain' })).toBe('run.bat.txt')
    expect(safeDownloadName('index.html', { kind: 'text', mime: 'text/html' })).toBe('index.html.txt')
    expect(safeDownloadName('blob', { mime: 'application/x-msdownload' })).toBe('blob.bin')
    expect(safeDownloadName('video.webm', { kind: 'video', mime: 'video/webm' })).toBe('video.webm')
    expect(safeDownloadName('clip.html', { kind: 'video', mime: 'video/mp4' })).toBe('clip.html.mp4')
    expect(safeDownloadName('clip', { mime: 'video/webm' })).toBe('clip.webm')
    expect(safeDownloadName('pic.exe', { mime: 'image/png' })).toBe('pic.exe.png')
  })

  it('never ends in an executable or page extension', () => {
    const hostile = ['x.exe', 'x.html', 'x.svg', 'x.js', 'x.hta', 'x.ps1', 'x.sh', 'x.py', `x${RLO}gnp.exe`, 'x.exe.', 'x.exe ']
    for (const name of hostile) {
      for (const options of [
        { kind: 'image' as const, mime: 'image/png' },
        { kind: 'pdf' as const, mime: 'application/pdf' },
        { kind: 'text' as const, mime: 'text/plain' },
        { mime: 'application/octet-stream' },
        {},
      ]) {
        const out = safeDownloadName(name, options)
        expect(out, `${JSON.stringify(name)} ${JSON.stringify(options)}`).toMatch(/\.(png|jpg|webp|gif|avif|mp4|webm|pdf|txt|md|csv|json|bin)$/)
      }
    }
  })

  it('caps the length but keeps the extension, and never returns an empty name', () => {
    const long = safeDownloadName('a'.repeat(500) + '.pdf', { kind: 'pdf' })
    expect([...long].length).toBeLessThanOrEqual(120)
    expect(long.endsWith('.pdf')).toBe(true)
    const emoji = safeDownloadName('\u{1F600}'.repeat(300), { kind: 'image', mime: 'image/png' })
    expect([...emoji].length).toBeLessThanOrEqual(120)
    expect(emoji.endsWith('.png')).toBe(true)
    expect(safeDownloadName('', { kind: 'text' })).toBe('file.txt')
    expect(safeDownloadName(`${RLO}\u200B...`, { kind: 'pdf' })).toBe('file.pdf')
    expect(safeDownloadName(null, { kind: 'image', mime: 'image/gif' })).toBe('file.gif')
    expect(safeDownloadName('.png', { kind: 'image', mime: 'image/png' })).toBe('png.png')
  })
})
