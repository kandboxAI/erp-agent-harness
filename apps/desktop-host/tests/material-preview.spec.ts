import { describe, expect, it, vi } from 'vitest'
import { OfficeToPdfGeneration, OfficeToPdfKey, type OfficeToPdfRequest } from '@deepseek-ai/dsh-office-to-pdf'
import { createMaterialPreview } from '../src/material-preview.ts'

const fileId = '0190f4c0-0000-7000-8000-000000000001'
const pdf = new TextEncoder().encode('%PDF-1.7\npreview')
const docx = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0, 0, 0, 0])
const xlsx = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1, 2, 3, 4])

function ticket(fileName: string, size: number, url = '/api/files/local/signed-token') {
  return {
    status: 200,
    body: JSON.stringify({
      code: 0,
      data: { id: fileId, file_name: fileName, file_size: size, content_type: 'application/octet-stream', url },
    }),
  }
}

function request(id = fileId, action = 'preview-pdf'): Request {
  return new Request(`http://127.0.0.1/api/erp/material-library/${action}?file_id=${id}`)
}

describe('personal library PDF preview', () => {
  it('returns only authorized PDF bytes with no-store', async () => {
    const fetcher = vi.fn(async () => new Response(pdf))
    const preview = createMaterialPreview({
      apiOrigin: 'https://erp.example.com', authorize: async () => ticket('notes.pdf', pdf.byteLength),
      office: () => undefined, fetcher,
    })
    const response = await preview(request())
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('application/pdf')
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(pdf)
    expect(fetcher).toHaveBeenCalledWith(new URL('https://erp.example.com/api/files/local/signed-token'),
      expect.objectContaining({ redirect: 'error', credentials: 'omit' }))
  })

  it('downloads an Office original only once, after converter admission', async () => {
    const fetcher = vi.fn(async () => new Response(docx))
    const convert = vi.fn(async ({ extension, source }: OfficeToPdfRequest, signal: AbortSignal) => {
      expect(fetcher).not.toHaveBeenCalled()
      expect(extension).toBe('docx')
      expect(source.bytes).toBe(docx.byteLength)
      expect(await source.read(signal, docx.byteLength)).toEqual({ bytes: docx, version: source.version })
      return { pdf, missingFonts: [], cacheKey: OfficeToPdfKey('cache'), generation: OfficeToPdfGeneration('generation') }
    })
    const preview = createMaterialPreview({
      apiOrigin: 'https://erp.example.com', authorize: async () => ticket('plan.docx', docx.byteLength),
      office: () => convert, fetcher,
    })
    const response = await preview(request())
    expect(response.status).toBe(200)
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(pdf)
    expect(convert).toHaveBeenCalledOnce()
    expect(fetcher).toHaveBeenCalledOnce()
  })

  it('returns authorized XLSX bytes unchanged for the DSH spreadsheet renderer', async () => {
    const fetcher = vi.fn(async () => new Response(xlsx))
    const office = vi.fn()
    const preview = createMaterialPreview({
      apiOrigin: 'https://erp.example.com', authorize: async () => ticket('table.xlsx', xlsx.byteLength),
      office, fetcher,
    }, 'excel')
    const response = await preview(request(fileId, 'preview-excel'))
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(xlsx)
    expect(office).not.toHaveBeenCalled()
  })

  it('authorizes shared workbooks by document ID and verifies the returned identity', async () => {
    const documentId = '0190f4c0-0000-7000-8000-000000000002'
    const personal = vi.fn()
    const fetcher = vi.fn(async () => new Response(xlsx))
    const reply = ticket('table.xlsx', xlsx.byteLength)
    const body = JSON.parse(reply.body)
    body.data.document_id = documentId
    const shared = vi.fn(async () => ({ ...reply, body: JSON.stringify(body) }))
    const preview = createMaterialPreview({
      apiOrigin: 'https://erp.example.com', authorize: personal, authorizeDocument: shared,
      office: () => undefined, fetcher,
    }, 'excel')
    const url = 'http://127.0.0.1/api/erp/material-library/preview-excel?document_id='
    expect((await preview(new Request(url + documentId))).status).toBe(200)
    expect(shared).toHaveBeenCalledWith(documentId, expect.any(AbortSignal))
    expect((await preview(new Request(url + fileId))).status).toBe(502)
    expect(fetcher).toHaveBeenCalledOnce()
    expect(personal).not.toHaveBeenCalled()
  })

  it('limits spreadsheet previews and rejects other formats', async () => {
    const fetcher = vi.fn(async () => new Response(xlsx))
    const large = createMaterialPreview({ apiOrigin: 'https://erp.example.com',
      authorize: async () => ticket('table.xlsx', 16 * 1024 * 1024 + 1), office: () => undefined, fetcher }, 'excel')
    expect((await large(request(fileId, 'preview-excel'))).status).toBe(413)
    const other = createMaterialPreview({ apiOrigin: 'https://erp.example.com',
      authorize: async () => ticket('notes.pdf', pdf.byteLength), office: () => undefined, fetcher }, 'excel')
    expect((await other(request(fileId, 'preview-excel'))).status).toBe(415)
    expect(fetcher).not.toHaveBeenCalled()
  })

  it('refuses malformed ids, non-document extensions, oversized files and foreign storage', async () => {
    const authorize = vi.fn(async () => ticket('notes.pdf', pdf.byteLength, 'https://cdn.example.com/file.pdf'))
    const fetcher = vi.fn(async () => new Response(pdf))
    const preview = createMaterialPreview({ apiOrigin: 'https://erp.example.com', authorize, office: () => undefined, fetcher })
    expect((await preview(request('not-a-uuid'))).status).toBe(400)
    expect((await preview(request())).status).toBe(502)
    expect(fetcher).not.toHaveBeenCalled()

    const textFile = createMaterialPreview({ apiOrigin: 'https://erp.example.com',
      authorize: async () => ticket('notes.txt', 4), office: () => undefined, fetcher })
    expect((await textFile(request())).status).toBe(415)

    const large = createMaterialPreview({ apiOrigin: 'https://erp.example.com',
      authorize: async () => ticket('notes.pdf', 21 * 1024 * 1024), office: () => undefined, fetcher })
    expect((await large(request())).status).toBe(413)
    expect(fetcher).not.toHaveBeenCalled()
  })

  it('passes an authorization refusal through without fetching the original', async () => {
    const fetcher = vi.fn(async () => new Response(pdf))
    const preview = createMaterialPreview({ apiOrigin: 'https://erp.example.com',
      authorize: async () => ({ status: 404, body: JSON.stringify({ message: 'not found' }) }),
      office: () => undefined, fetcher })
    expect((await preview(request())).status).toBe(404)
    expect(fetcher).not.toHaveBeenCalled()
  })

  it('does not follow an approved storage response to a different origin', async () => {
    const fetcher = vi.fn(async () => new Response(null, {
      status: 302, headers: { location: 'https://other.example.com/file.pdf' },
    }))
    const preview = createMaterialPreview({ apiOrigin: 'https://erp.example.com',
      storageOrigins: 'https://oss.example.com',
      authorize: async () => ticket('notes.pdf', pdf.byteLength, 'https://oss.example.com/object?signature=private'),
      office: () => undefined, fetcher })
    const response = await preview(request())
    expect(response.status).toBe(502)
    expect(await response.text()).toBe('')
    expect(response.headers.has('location')).toBe(false)
    expect(fetcher).toHaveBeenCalledExactlyOnceWith(new URL('https://oss.example.com/object?signature=private'),
      expect.objectContaining({ redirect: 'error', credentials: 'omit' }))
  })

  it.each(['<html>not a PDF</html>', '%PDF-1.7\nbut longer than the ticket'])('rejects invalid original bytes: %s', async (value) => {
    const bytes = new TextEncoder().encode(value)
    const preview = createMaterialPreview({ apiOrigin: 'https://erp.example.com',
      authorize: async () => ticket('notes.pdf', value.startsWith('%PDF') ? pdf.byteLength : bytes.byteLength),
      office: () => undefined, fetcher: async () => new Response(bytes) })
    const response = await preview(request())
    expect(response.status).toBe(422)
    expect(await response.text()).toBe('')
  })

  it('aborts the original read while conversion is pending', async () => {
    const started = Promise.withResolvers<undefined>()
    const controller = new AbortController()
    const cancel = new DOMException('Preview closed', 'AbortError')
    const fetcher: typeof fetch = async (_url, init) => {
      const signal = init?.signal
      if (!signal) throw new Error('Missing preview lifetime')
      return new Response(new ReadableStream({
        start(stream) {
          signal.addEventListener('abort', () => { stream.error(signal.reason) }, { once: true })
          started.resolve(undefined)
        },
      }))
    }
    const preview = createMaterialPreview({ apiOrigin: 'https://erp.example.com',
      authorize: async () => ticket('plan.docx', docx.byteLength), fetcher,
      office: () => async ({ source }, signal) => {
        await source.read(signal, docx.byteLength)
        throw new Error('An aborted document must not reach conversion')
      },
    })
    const pending = preview(new Request(request(), { signal: controller.signal }))
    await started.promise
    const rejected = expect(pending).rejects.toBe(cancel)
    controller.abort(cancel)
    await rejected
  })

  it('delivers PDF output from a separately allowed HTTPS storage origin', async () => {
    const preview = createMaterialPreview({ apiOrigin: 'https://erp.example.com',
      storageOrigins: 'https://oss.example.com',
      authorize: async () => ticket('notes.pdf', pdf.byteLength, 'https://oss.example.com/bucket/notes.pdf'),
      office: () => undefined, fetcher: async () => new Response(pdf) })
    expect((await preview(request())).status).toBe(200)
  })

  it('reuses cached PDF bytes only after live authorization and evicts on auth generation change', async () => {
    let generation = 1
    let authorized = true
    const authorize = vi.fn(async () => authorized ? ticket('notes.pdf', pdf.byteLength) : { status: 403, body: '{}' })
    const fetcher = vi.fn(async () => new Response(pdf))
    const preview = createMaterialPreview({
      apiOrigin: 'https://erp.example.com', authorize, office: () => undefined, fetcher,
      cacheGeneration: () => generation,
    })

    expect((await preview(request())).status).toBe(200)
    expect((await preview(request())).status).toBe(200)
    expect(authorize).toHaveBeenCalledTimes(2)
    expect(fetcher).toHaveBeenCalledTimes(1)

    authorized = false
    expect((await preview(request())).status).toBe(403)
    expect(fetcher).toHaveBeenCalledTimes(1)

    authorized = true
    generation = 2
    expect((await preview(request())).status).toBe(200)
    expect(fetcher).toHaveBeenCalledTimes(2)
  })

  it('passes stable Office source key and version within one auth generation and rotates across accounts', async () => {
    let generation = 1
    const seen: { key: string; version: string }[] = []
    const convert = vi.fn(async ({ source }: OfficeToPdfRequest) => {
      seen.push({ key: source.key, version: source.version })
      return { pdf, missingFonts: [], cacheKey: OfficeToPdfKey('cache'), generation: OfficeToPdfGeneration('generation') }
    })
    const preview = createMaterialPreview({
      apiOrigin: 'https://erp.example.com',
      authorize: async () => ticket('plan.docx', docx.byteLength),
      office: () => convert,
      fetcher: vi.fn(async () => new Response(docx)),
      cacheGeneration: () => generation,
    })

    expect((await preview(request())).status).toBe(200)
    expect((await preview(request())).status).toBe(200)
    expect(seen[0]).toEqual(seen[1])

    generation = 2
    expect((await preview(request())).status).toBe(200)
    expect(seen[2]?.key).not.toBe(seen[0]?.key)
  })
})
