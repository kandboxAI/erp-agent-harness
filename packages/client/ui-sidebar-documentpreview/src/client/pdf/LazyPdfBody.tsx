/** Load the PDF renderer only after a PDF body is mounted. */
import { lazy, Suspense, useEffect, useState, type ReactNode } from 'react'
import type { FactoryComponentPropsOf } from '@deepseek-ai/dsh-client-ui-slots'
import { LoadingIndicator } from '../LoadingIndicator.tsx'
import { ZoomViewport, zoomSurfaceClass } from '../zoom/ZoomViewport.tsx'
import type { PdfBodyProps } from './pdf.tsx'
import type { PdfView } from './store.ts'

/** Complete, read-only PDF bytes supplied by an authorized preview owner. */
export interface PdfPreviewInput { readonly bytes: Uint8Array<ArrayBuffer> }

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface SlotFactoryMap {
    /** PDF reading outside a session tab, with state owned by each occurrence. */
    'document.preview.pdf': { scope: 'root'; props: PdfPreviewInput; locale: 'sidebarPdf' }
  }
}

const LoadedPdfBody = lazy(async () => ({ default: (await import('./pdf.tsx')).PdfBody }))
const LoadedPdfReader = lazy(async () => ({ default: (await import('./pdf.tsx')).PdfReader }))

/**
 * Suspend while the package-local PDF chunk arrives.
 * @param props - PDF body props supplied by the document slot.
 * @returns the deferred PDF renderer.
 */
export function LazyPdfBody(props: PdfBodyProps): ReactNode {
  const loading = <LoadingIndicator label={props.t('loading')} />
  return <Suspense fallback={loading}>
    <LoadedPdfBody {...props} loading={loading} />
  </Suspense>
}

function ignoreScrollport(): void {}

/**
 * Render one standalone PDF preview with occurrence-local page and zoom state.
 * @param props - Framework locale and complete, already-authorized PDF bytes.
 * @returns The deferred standalone PDF viewer.
 */
export function LazyPdfPreview({ bytes, t }: FactoryComponentPropsOf<'document.preview.pdf'>): ReactNode {
  const [view, setView] = useState<PdfView>({ page: 1 })
  const [lifetime] = useState(() => new AbortController())
  useEffect(() => () => lifetime.abort(), [lifetime])
  const loading = <LoadingIndicator label={t('loading')} />
  return <Suspense fallback={loading}>
    <LoadedPdfReader data={bytes} signal={lifetime.signal} view={view} pageLimit={300} t={t} loading={loading}
      ZoomViewport={ZoomViewport} zoomSurfaceClass={zoomSurfaceClass} scrollportRef={ignoreScrollport}
      pageVisible={(page) => { setView(current => current.page === page ? current : { ...current, page }) }}
      setPreference={(zoom) => { setView(current => ({ ...current, zoom })) }} />
  </Suspense>
}
