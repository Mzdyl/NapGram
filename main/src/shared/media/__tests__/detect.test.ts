import { bytesFromUtf8 } from '../../utils/binary.js'
import { describe, expect, it } from 'bun:test'
import { refineContainerExtension, resolveFileNameWithDetectedType } from '../detect.js'

/** OLE2 / CFB 文件头：D0 CF 11 E0 A1 B1 1A E1（.xls / .doc / .ppt / .msi 都是它）。 */
const CFB_MAGIC = new Uint8Array([0xD0, 0xCF, 0x11, 0xE0, 0xA1, 0xB1, 0x1A, 0xE1])

/** REAL OLE2 头 + 512B 头扇区 + 一个目录扇区，里面按 UTF-16LE 放着流名。 */
function cfbBytes(...streams: string[]): Uint8Array {
  const out = new Uint8Array(512 + 512)
  out.set(CFB_MAGIC, 0)
  // 头扇区剩余部分留 0，目录扇区从 512 开始，每条目录项 128B，名字在项的 0..63。
  let offset = 512
  const names = ['Root Entry', ...streams]
  for (const name of names) {
    for (let i = 0; i < name.length; i++) {
      out[offset + (i * 2)] = name.charCodeAt(i) & 0xFF
      out[offset + (i * 2) + 1] = 0
    }
    out[offset + (name.length * 2)] = 0
    out[offset + (name.length * 2) + 1] = 0
    offset += 128
  }
  return out
}

/** ZIP：PK\x03\x04 本地头 + 明文条目名（和真实 OOXML 的结构一致）。 */
function zipBytes(...entries: string[]): Uint8Array {
  const chunks: Uint8Array[] = [new Uint8Array([0x50, 0x4B, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00])]
  for (const entry of entries)
    chunks.push(bytesFromUtf8(entry))
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0)
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.length
  }
  return out
}

const XLS_BYTES = cfbBytes('Workbook')
const XLSX_BYTES = zipBytes('[Content_Types].xml', 'xl/workbook.xml')
const DOC_BYTES = cfbBytes('WordDocument')
const PPT_BYTES = cfbBytes('PowerPoint Document')

// file-type 对这两个容器的真实返回值
const CFB_TYPE = { ext: 'cfb', mime: 'application/x-cfb' }
const ZIP_TYPE = { ext: 'zip', mime: 'application/zip' }

describe('resolveFileNameWithDetectedType', () => {
  it('原文件名带扩展名时，绝不按 magic 覆盖（xls 不能变 cfb）', () => {
    expect(resolveFileNameWithDetectedType('report.xls', CFB_TYPE, XLS_BYTES)).toBe('report.xls')
    expect(resolveFileNameWithDetectedType('report.doc', CFB_TYPE, DOC_BYTES)).toBe('report.doc')
    expect(resolveFileNameWithDetectedType('report.ppt', CFB_TYPE, PPT_BYTES)).toBe('report.ppt')
  })

  it('xlsx / docx 同理（不能变 zip）', () => {
    expect(resolveFileNameWithDetectedType('report.xlsx', ZIP_TYPE, XLSX_BYTES)).toBe('report.xlsx')
    expect(resolveFileNameWithDetectedType('report.docx', ZIP_TYPE, XLSX_BYTES)).toBe('report.docx')
  })

  it('原扩展名大小写、多点文件名、奇怪扩展名都原样保留', () => {
    expect(resolveFileNameWithDetectedType('Report.XLS', CFB_TYPE, XLS_BYTES)).toBe('Report.XLS')
    expect(resolveFileNameWithDetectedType('年度报表.2024.xls', CFB_TYPE, XLS_BYTES)).toBe('年度报表.2024.xls')
    expect(resolveFileNameWithDetectedType('archive.tar.gz', ZIP_TYPE, XLSX_BYTES)).toBe('archive.tar.gz')
  })

  it('无扩展名 + OLE2 头 → 按容器里的流名补 xls/doc/ppt，认不出才 cfb', () => {
    expect(resolveFileNameWithDetectedType('report', CFB_TYPE, XLS_BYTES)).toBe('report.xls')
    expect(resolveFileNameWithDetectedType('report', CFB_TYPE, DOC_BYTES)).toBe('report.doc')
    expect(resolveFileNameWithDetectedType('report', CFB_TYPE, PPT_BYTES)).toBe('report.ppt')
    expect(resolveFileNameWithDetectedType('report', CFB_TYPE, cfbBytes())).toBe('report.cfb')
  })

  it('无扩展名 + ZIP 头 → OOXML 补 xlsx/docx/pptx，纯 zip 才叫 zip', () => {
    expect(resolveFileNameWithDetectedType('report', ZIP_TYPE, XLSX_BYTES)).toBe('report.xlsx')
    expect(resolveFileNameWithDetectedType('doc', ZIP_TYPE, zipBytes('[Content_Types].xml', 'word/document.xml'))).toBe('doc.docx')
    expect(resolveFileNameWithDetectedType('deck', ZIP_TYPE, zipBytes('[Content_Types].xml', 'ppt/presentation.xml'))).toBe('deck.pptx')
    expect(resolveFileNameWithDetectedType('bundle', ZIP_TYPE, zipBytes('index.html'))).toBe('bundle.zip')
  })

  it('非容器扩展名直接补，不做额外嗅探', () => {
    expect(resolveFileNameWithDetectedType('photo', { ext: 'jpg', mime: 'image/jpeg' })).toBe('photo.jpg')
    expect(resolveFileNameWithDetectedType('photo', { ext: 'jpg', mime: 'image/jpeg' }, XLS_BYTES)).toBe('photo.jpg')
  })

  it('没探测出类型时保持原名，空名兜底 file', () => {
    expect(resolveFileNameWithDetectedType('report.xls', undefined)).toBe('report.xls')
    expect(resolveFileNameWithDetectedType('mystery', undefined)).toBe('mystery')
    expect(resolveFileNameWithDetectedType('', { ext: 'zip' }, XLSX_BYTES)).toBe('file.xlsx')
  })
})

describe('refineContainerExtension', () => {
  it('cfb 按 OLE2 目录项流名细化', () => {
    expect(refineContainerExtension(XLS_BYTES, 'cfb')).toBe('xls')
    expect(refineContainerExtension(cfbBytes('Book'), 'cfb')).toBe('xls')
    expect(refineContainerExtension(DOC_BYTES, 'cfb')).toBe('doc')
    expect(refineContainerExtension(PPT_BYTES, 'cfb')).toBe('ppt')
    expect(refineContainerExtension(cfbBytes('DigitalSignature'), 'cfb')).toBe('cfb')
  })

  it('zip 只认 OOXML 的 [Content_Types].xml，避免把普通 zip 叫成 xlsx', () => {
    expect(refineContainerExtension(XLSX_BYTES, 'zip')).toBe('xlsx')
    expect(refineContainerExtension(zipBytes('readme.txt'), 'zip')).toBe('zip')
  })

  it('其它扩展名原样返回', () => {
    expect(refineContainerExtension(new Uint8Array(0), 'png')).toBe('png')
  })
})
