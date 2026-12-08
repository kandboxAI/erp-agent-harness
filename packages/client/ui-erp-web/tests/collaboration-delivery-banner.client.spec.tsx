// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { ConversationTurnDataMap } from '@deepseek-ai/dsh-client-ui-conversation/client'
import { CollaborationDeliveryBanner } from '../src/client/CollaborationDeliveryBanner.tsx'
import { zh } from '../src/client/locales.ts'
import { makeTranslate } from '../../../test-support/client-runtime/src/translate.ts'

let accountListeners: Array<() => void> = []

function subscribeAccount(listener: () => void): () => void {
  accountListeners.push(listener)
  return () => {
    accountListeners = accountListeners.filter(item => item !== listener)
  }
}

function makeTurn(turnNo: number, paths: readonly string[]): PropsRuntime<'conversation.chat.turnTail'>['turn'] {
  const presented = paths.map((path, index) => ({ path, seq: 10, index }))
  const values: Partial<ConversationTurnDataMap> = { deliverables: { produced: [], presented } }
  return {
    turn: turnNo,
    start: undefined,
    end: undefined,
    status: 'closed',
    steps: [],
    data: {
      get: key => values[key],
      source: key => ({ getSnapshot: () => values[key], subscribe: () => () => {} }),
    },
  }
}

afterEach(() => {
  act(() => {
    for (const listener of [...accountListeners]) listener()
  })
  accountListeners = []
  cleanup()
  vi.unstubAllGlobals()
})

describe('CollaborationDeliveryBanner', () => {
  it('stays hidden for non-collaboration sessions', async () => {
    const fetcher = vi.fn(async (url: string) => {
      if (url.endsWith('/collaboration-target')) {
        return Response.json({ code: 0, data: { baseId: null } })
      }
      throw new Error(`Unexpected request: ${url}`)
    })
    vi.stubGlobal('fetch', fetcher)

    render(
      <CollaborationDeliveryBanner
        turn={makeTurn(1, ['方案.docx'])}
        sessionId={'local-private' as PropsRuntime<'conversation.chat.turnTail'>['sessionId']}
        t={makeTranslate(zh)}
        onAccountChange={subscribeAccount}
      />,
    )

    await waitFor(() => { expect(fetcher).toHaveBeenCalledOnce() })
    expect(screen.queryByRole('region')).toBeNull()
  })

  it('stays hidden when the current user lacks contribute permission (403)', async () => {
    const fetcher = vi.fn(async (url: string) => {
      if (url.endsWith('/collaboration-target')) {
        return Response.json({ code: 0, data: { baseId: '0190f4c0-0000-7000-8000-000000000001', baseName: '运营库' } })
      }
      if (url.endsWith('/match-documents')) {
        return Response.json({ code: 403, message: '无权执行此知识操作' }, { status: 403 })
      }
      throw new Error(`Unexpected request: ${url}`)
    })
    vi.stubGlobal('fetch', fetcher)

    render(
      <CollaborationDeliveryBanner
        turn={makeTurn(1, ['工作方案.pptx'])}
        sessionId={'erp-shared-0190f4c0-0000-7000-8000-000000000099' as PropsRuntime<'conversation.chat.turnTail'>['sessionId']}
        t={makeTranslate(zh)}
        onAccountChange={subscribeAccount}
      />,
    )

    await waitFor(() => { expect(fetcher).toHaveBeenCalledTimes(2) })
    expect(screen.queryByRole('region')).toBeNull()
  })

  it('defaults to revising matching documents and submits resolved local delivery coordinates', async () => {
    const baseId = '0190f4c0-0000-7000-8000-000000000001'
    const docId = '0190f4c0-0000-7000-8000-000000000010'
    const calls: Array<{ url: string; body: Record<string, unknown> }> = []
    const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
      const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as Record<string, unknown>
      calls.push({ url, body })
      if (url.endsWith('/collaboration-target')) {
        return Response.json({ code: 0, data: { baseId, baseName: '运营共享库' } })
      }
      if (url.endsWith('/match-documents')) {
        return Response.json({
          code: 0,
          data: {
            base_id: baseId,
            knowledge_base_name: '运营共享库',
            items: [
              {
                file_name: '方案.docx',
                matches: [{
                  document_id: docId,
                  document_name: '方案.docx',
                  folder_path: '2026项目资料',
                  document_type: 'file',
                  current_version_no: 2,
                  version_status_code: 'published',
                  base_source_hash_snapshot: 'a'.repeat(64),
                  can_revise: true,
                  conflict_reason: null,
                }],
              },
              {
                file_name: '预算.xlsx',
                matches: [],
              },
            ],
          },
        })
      }
      if (url.endsWith('/revise')) {
        return Response.json({ code: 0, data: { document_name: '方案.docx', version_status_code: 'review' } })
      }
      if (url.endsWith('/contribute')) {
        return Response.json({ code: 0, data: { document_name: '预算.xlsx', version_status_code: 'published' } })
      }
      throw new Error(`Unexpected request: ${url}`)
    })
    vi.stubGlobal('fetch', fetcher)

    render(
      <CollaborationDeliveryBanner
        turn={makeTurn(2, ['dir/方案.docx', '预算.xlsx', 'helper.py'])}
        sessionId={'erp-shared-0190f4c0-0000-7000-8000-000000000055' as PropsRuntime<'conversation.chat.turnTail'>['sessionId']}
        resolveCoordinates={() => ({ sessionId: 'local-exec-1', seq: 42 })}
        t={makeTranslate(zh)}
        onAccountChange={subscribeAccount}
      />,
    )

    await screen.findByText('上传到共享知识库 · 运营共享库')
    expect(screen.getByText('方案.docx')).toBeTruthy()
    expect(screen.getByText('预算.xlsx')).toBeTruthy()
    expect(screen.queryByText('helper.py')).toBeNull()
    expect(screen.getByRole<HTMLSelectElement>('combobox', { name: '上传方式' }).value).toBe(docId)

    fireEvent.click(screen.getByRole('button', { name: '上传到知识库（2）' }))

    await screen.findByText('已处理 2 份交付文件')
    expect(screen.getByText('待审核')).toBeTruthy()
    expect(screen.getByText('已发布')).toBeTruthy()

    const reviseCall = calls.find(entry => entry.url.endsWith('/revise'))
    expect(reviseCall?.body).toEqual({
      base_id: baseId,
      document_id: docId,
      base_source_hash_snapshot: 'a'.repeat(64),
      delivery: { sessionId: 'local-exec-1', seq: 42, index: 0 },
    })
    const contributeCall = calls.find(entry => entry.url.endsWith('/contribute'))
    expect(contributeCall?.body).toEqual({
      base_id: baseId,
      delivery: { sessionId: 'local-exec-1', seq: 42, index: 1 },
    })
  })

  it('offers fallback to creating a new document when concurrent 409 conflict happens on revise', async () => {
    const baseId = '0190f4c0-0000-7000-8000-000000000002'
    const docId = '0190f4c0-0000-7000-8000-000000000020'
    const fetcher = vi.fn(async (url: string) => {
      if (url.endsWith('/collaboration-target')) {
        return Response.json({ code: 0, data: { baseId, baseName: '流程资料库' } })
      }
      if (url.endsWith('/match-documents')) {
        return Response.json({
          code: 0,
          data: {
            base_id: baseId,
            knowledge_base_name: '流程资料库',
            items: [{
              file_name: '操作指南.pptx',
              matches: [{
                document_id: docId,
                document_name: '操作指南.pptx',
                folder_path: '',
                document_type: 'file',
                current_version_no: 1,
                version_status_code: 'published',
                base_source_hash_snapshot: 'b'.repeat(64),
                can_revise: true,
                conflict_reason: null,
              }],
            }],
          },
        })
      }
      if (url.endsWith('/revise')) {
        return Response.json({ code: 409, message: '该文档已有其他人员的待处理版本，请先完成或撤回原版本' }, { status: 409 })
      }
      if (url.endsWith('/contribute')) {
        return Response.json({ code: 0, data: { document_name: '操作指南.pptx', version_status_code: 'review' } })
      }
      throw new Error(`Unexpected request: ${url}`)
    })
    vi.stubGlobal('fetch', fetcher)

    render(
      <CollaborationDeliveryBanner
        turn={makeTurn(3, ['操作指南.pptx'])}
        sessionId={'local-shared-2' as PropsRuntime<'conversation.chat.turnTail'>['sessionId']}
        t={makeTranslate(zh)}
        onAccountChange={subscribeAccount}
      />,
    )

    await screen.findByText('上传到共享知识库 · 流程资料库')
    fireEvent.click(screen.getByRole('button', { name: '上传到知识库（1）' }))

    await screen.findByText('该文档已有其他人员的待处理版本，请先完成或撤回原版本')
    fireEvent.click(screen.getByRole('button', { name: '改用新建' }))
    fireEvent.click(screen.getByRole('button', { name: '上传到知识库（1）' }))

    await screen.findByText('已处理 1 份交付文件')
  })

  it('polls match-documents until queued publications reach a terminal state', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      const baseId = '0190f4c0-0000-7000-8000-000000000003'
      const docId = '0190f4c0-0000-7000-8000-000000000030'
      let matchCalls = 0
      const fetcher = vi.fn(async (url: string) => {
        if (url.endsWith('/collaboration-target')) {
          return Response.json({ code: 0, data: { baseId, baseName: '流程手册库' } })
        }
        if (url.endsWith('/match-documents')) {
          matchCalls += 1
          if (matchCalls === 1) {
            return Response.json({
              code: 0,
              data: { base_id: baseId, knowledge_base_name: '流程手册库', items: [{ file_name: '计划.docx', matches: [] }] },
            })
          }
          return Response.json({
            code: 0,
            data: {
              base_id: baseId,
              knowledge_base_name: '流程手册库',
              items: [{
                file_name: '计划.docx',
                matches: [{
                  document_id: docId,
                  document_name: '计划.docx',
                  folder_path: '',
                  document_type: 'file',
                  current_version_no: 1,
                  version_status_code: 'published',
                  publish_status_code: 'complete',
                  base_source_hash_snapshot: 'c'.repeat(64),
                  can_revise: true,
                  conflict_reason: null,
                }],
              }],
            },
          })
        }
        if (url.endsWith('/contribute')) {
          return Response.json({
            code: 0,
            data: { id: docId, document_name: '计划.docx', version_status_code: 'approved', publish_status_code: 'queued' },
          })
        }
        throw new Error(`Unexpected request: ${url}`)
      })
      vi.stubGlobal('fetch', fetcher)

      render(
        <CollaborationDeliveryBanner
          turn={makeTurn(4, ['计划.docx'])}
          sessionId={'local-shared-3' as PropsRuntime<'conversation.chat.turnTail'>['sessionId']}
          t={makeTranslate(zh)}
          onAccountChange={subscribeAccount}
        />,
      )

      await screen.findByText('上传到共享知识库 · 流程手册库')
      fireEvent.click(screen.getByRole('button', { name: '上传到知识库（1）' }))
      await screen.findByText('发布中')

      await act(async () => {
        await vi.advanceTimersByTimeAsync(3_100)
      })
      await screen.findByText('已发布')
      const countAfterPublished = matchCalls
      await act(async () => {
        await vi.advanceTimersByTimeAsync(6_500)
      })
      expect(matchCalls).toBe(countAfterPublished)
    } finally {
      vi.useRealTimers()
    }
  })

  it('blocks duplicate creation while an existing version is publishing and auto-switches to revise once published', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      const baseId = '0190f4c0-0000-7000-8000-000000000004'
      const docId = '0190f4c0-0000-7000-8000-000000000040'
      let matchCalls = 0
      const fetcher = vi.fn(async (url: string) => {
        if (url.endsWith('/collaboration-target')) {
          return Response.json({ code: 0, data: { baseId, baseName: '项目·资料迁移' } })
        }
        if (url.endsWith('/match-documents')) {
          matchCalls += 1
          if (matchCalls === 1) {
            return Response.json({
              code: 0,
              data: {
                base_id: baseId,
                knowledge_base_name: '项目·资料迁移',
                items: [{
                  file_name: '作业指导书计划.docx',
                  matches: [{
                    document_id: docId,
                    document_name: '作业指导书计划.docx',
                    folder_path: '',
                    document_type: 'file',
                    current_version_no: 3,
                    version_status_code: 'approved',
                    publish_status_code: 'indexing',
                    base_source_hash_snapshot: '',
                    can_revise: false,
                    conflict_reason: '上一版本正在自动发布中，请稍后刷新状态',
                  }],
                }],
              },
            })
          }
          return Response.json({
            code: 0,
            data: {
              base_id: baseId,
              knowledge_base_name: '项目·资料迁移',
              items: [{
                file_name: '作业指导书计划.docx',
                matches: [{
                  document_id: docId,
                  document_name: '作业指导书计划.docx',
                  folder_path: '',
                  document_type: 'file',
                  current_version_no: 3,
                  version_status_code: 'published',
                  publish_status_code: 'complete',
                  base_source_hash_snapshot: 'd'.repeat(64),
                  can_revise: true,
                  conflict_reason: null,
                }],
              }],
            },
          })
        }
        throw new Error(`Unexpected request: ${url}`)
      })
      vi.stubGlobal('fetch', fetcher)

      render(
        <CollaborationDeliveryBanner
          turn={makeTurn(5, ['作业指导书计划.docx'])}
          sessionId={'local-shared-4' as PropsRuntime<'conversation.chat.turnTail'>['sessionId']}
          t={makeTranslate(zh)}
          onAccountChange={subscribeAccount}
        />,
      )

      await screen.findByText('等待发布完成')
      expect(screen.getByRole<HTMLInputElement>('checkbox').disabled).toBe(true)
      expect(screen.getByRole<HTMLButtonElement>('button', { name: '上传到知识库（0）' }).disabled).toBe(true)
      expect(screen.getByText(/上一版本正在自动发布中/)).toBeTruthy()

      await act(async () => {
        await vi.advanceTimersByTimeAsync(3_100)
      })
      await waitFor(() => {
        expect(screen.getByRole<HTMLSelectElement>('combobox', { name: '上传方式' }).value).toBe(docId)
      })
      expect(screen.getByRole<HTMLInputElement>('checkbox').checked).toBe(true)
      expect(screen.getByRole('button', { name: '上传到知识库（1）' })).toBeTruthy()
    } finally {
      vi.useRealTimers()
    }
  })

  it('stays hidden on reload when the delivered file matches the published version hash and prompts v2 only after content changes', async () => {
    const baseId = '0190f4c0-0000-7000-8000-000000000005'
    const docId = '0190f4c0-0000-7000-8000-000000000050'
    const hashV1 = '1'.repeat(64)
    const hashV2 = '2'.repeat(64)
    let localHash = hashV1
    const fetcher = vi.fn(async (url: string) => {
      if (url.endsWith('/collaboration-target')) {
        return Response.json({ code: 0, data: { baseId, baseName: '资料·操作手册' } })
      }
      if (url.endsWith('/match-documents')) {
        return Response.json({
          code: 0,
          data: {
            base_id: baseId,
            knowledge_base_name: '资料·操作手册',
            items: [{
              file_name: '操作流程导览.pptx',
              local_content_sha256: localHash,
              recorded_upload: null,
              matches: [{
                document_id: docId,
                document_name: '操作流程导览.pptx',
                folder_path: '',
                document_type: 'file',
                current_version_no: 1,
                version_status_code: 'published',
                publish_status_code: 'complete',
                base_source_hash_snapshot: 'e'.repeat(64),
                latest_content_sha256: hashV1,
                can_revise: true,
                conflict_reason: null,
              }],
            }],
          },
        })
      }
      throw new Error(`Unexpected request: ${url}`)
    })
    vi.stubGlobal('fetch', fetcher)

    const first = render(
      <CollaborationDeliveryBanner
        turn={makeTurn(6, ['操作流程导览.pptx'])}
        sessionId={'local-shared-5' as PropsRuntime<'conversation.chat.turnTail'>['sessionId']}
        t={makeTranslate(zh)}
        onAccountChange={subscribeAccount}
      />,
    )

    await waitFor(() => { expect(fetcher).toHaveBeenCalledTimes(2) })
    expect(screen.queryByRole('region')).toBeNull()
    first.unmount()

    localHash = hashV2
    render(
      <CollaborationDeliveryBanner
        turn={makeTurn(6, ['操作流程导览.pptx'])}
        sessionId={'local-shared-5' as PropsRuntime<'conversation.chat.turnTail'>['sessionId']}
        t={makeTranslate(zh)}
        onAccountChange={subscribeAccount}
      />,
    )

    await screen.findByText('上传到共享知识库 · 资料·操作手册')
    expect(screen.getByRole('option', { name: '更新为 v2' })).toBeTruthy()
  })

  it('resumes tracking publishing status on reload when the same content is still indexing and updates to published', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      const baseId = '0190f4c0-0000-7000-8000-000000000006'
      const docId = '0190f4c0-0000-7000-8000-000000000060'
      const hashV1 = '3'.repeat(64)
      let matchCalls = 0
      const fetcher = vi.fn(async (url: string) => {
        if (url.endsWith('/collaboration-target')) {
          return Response.json({ code: 0, data: { baseId, baseName: '资料·操作手册' } })
        }
        if (url.endsWith('/match-documents')) {
          matchCalls += 1
          const published = matchCalls >= 2
          return Response.json({
            code: 0,
            data: {
              base_id: baseId,
              knowledge_base_name: '资料·操作手册',
              items: [{
                file_name: '操作流程导览.pptx',
                local_content_sha256: hashV1,
                recorded_upload: null,
                matches: [{
                  document_id: docId,
                  document_name: '操作流程导览.pptx',
                  folder_path: '',
                  document_type: 'file',
                  current_version_no: 1,
                  version_status_code: published ? 'published' : 'approved',
                  publish_status_code: published ? 'complete' : 'indexing',
                  base_source_hash_snapshot: published ? 'f'.repeat(64) : '',
                  latest_content_sha256: hashV1,
                  can_revise: published,
                  conflict_reason: published ? null : '上一版本正在自动发布中，请稍后刷新状态',
                }],
              }],
            },
          })
        }
        throw new Error(`Unexpected request: ${url}`)
      })
      vi.stubGlobal('fetch', fetcher)

      render(
        <CollaborationDeliveryBanner
          turn={makeTurn(7, ['操作流程导览.pptx'])}
          sessionId={'local-shared-6' as PropsRuntime<'conversation.chat.turnTail'>['sessionId']}
          t={makeTranslate(zh)}
          onAccountChange={subscribeAccount}
        />,
      )

      await screen.findByText('发布中')
      expect(screen.queryByRole('button', { name: /上传到知识库/ })).toBeNull()

      await act(async () => {
        await vi.advanceTimersByTimeAsync(3_100)
      })
      await screen.findByText('已发布')
    } finally {
      vi.useRealTimers()
    }
  })

  it('updates review status to published when returning focus or clicking refresh', async () => {
    const baseId = '0190f4c0-0000-7000-8000-000000000007'
    const docId = '0190f4c0-0000-7000-8000-000000000070'
    const hashV1 = '4'.repeat(64)
    let matchCalls = 0
    const fetcher = vi.fn(async (url: string) => {
      if (url.endsWith('/collaboration-target')) {
        return Response.json({ code: 0, data: { baseId, baseName: '资料·操作手册' } })
      }
      if (url.endsWith('/match-documents')) {
        matchCalls += 1
        if (matchCalls === 1) {
          return Response.json({
            code: 0,
            data: {
              base_id: baseId,
              knowledge_base_name: '资料·操作手册',
              items: [{ file_name: '操作指南.pptx', local_content_sha256: hashV1, matches: [] }],
            },
          })
        }
        return Response.json({
          code: 0,
          data: {
            base_id: baseId,
            knowledge_base_name: '资料·操作手册',
            items: [{
              file_name: '操作指南.pptx',
              local_content_sha256: hashV1,
              matches: [{
                document_id: docId,
                document_name: '操作指南.pptx',
                folder_path: '',
                document_type: 'file',
                current_version_no: 1,
                version_status_code: 'published',
                publish_status_code: 'complete',
                base_source_hash_snapshot: '9'.repeat(64),
                latest_content_sha256: hashV1,
                can_revise: true,
                conflict_reason: null,
              }],
            }],
          },
        })
      }
      if (url.endsWith('/contribute')) {
        return Response.json({
          code: 0,
          data: { id: docId, document_name: '操作指南.pptx', version_status_code: 'review', publish_status_code: 'idle' },
        })
      }
      throw new Error(`Unexpected request: ${url}`)
    })
    vi.stubGlobal('fetch', fetcher)

    render(
      <CollaborationDeliveryBanner
        turn={makeTurn(8, ['操作指南.pptx'])}
        sessionId={'local-shared-7' as PropsRuntime<'conversation.chat.turnTail'>['sessionId']}
        t={makeTranslate(zh)}
        onAccountChange={subscribeAccount}
      />,
    )

    await screen.findByText('上传到共享知识库 · 资料·操作手册')
    fireEvent.click(screen.getByRole('button', { name: '上传到知识库（1）' }))
    await screen.findByText('待审核')

    fireEvent.click(screen.getByRole('button', { name: '刷新状态' }))
    await screen.findByText('已发布')
    expect(screen.queryByRole('button', { name: '刷新状态' })).toBeNull()
  })

  it('persists dismissal hash so unchanged dismissed files stay hidden on reload and reappear when changed', async () => {
    const baseId = '0190f4c0-0000-7000-8000-000000000008'
    const hashV1 = '5'.repeat(64)
    const hashV2 = '6'.repeat(64)
    let localHash = hashV1
    const statePosts: Array<Record<string, unknown>> = []
    let persistedDismissed = false
    const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/collaboration-target')) {
        return Response.json({ code: 0, data: { baseId, baseName: '资料·操作手册' } })
      }
      if (url.endsWith('/collaboration-delivery-state')) {
        statePosts.push(JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as Record<string, unknown>)
        persistedDismissed = true
        return Response.json({ code: 0, data: { saved: 1 } })
      }
      if (url.endsWith('/match-documents')) {
        return Response.json({
          code: 0,
          data: {
            base_id: baseId,
            knowledge_base_name: '资料·操作手册',
            items: [{
              file_name: '导学案.docx',
              local_content_sha256: localHash,
              recorded_upload: persistedDismissed
                ? { base_id: baseId, key: 'local-shared-8:10:0', content_sha256: hashV1, dismissed: true, updated_at: 1 }
                : null,
              matches: [],
            }],
          },
        })
      }
      throw new Error(`Unexpected request: ${url}`)
    })
    vi.stubGlobal('fetch', fetcher)

    const first = render(
      <CollaborationDeliveryBanner
        turn={makeTurn(9, ['导学案.docx'])}
        sessionId={'local-shared-8' as PropsRuntime<'conversation.chat.turnTail'>['sessionId']}
        t={makeTranslate(zh)}
        onAccountChange={subscribeAccount}
      />,
    )
    await screen.findByText('上传到共享知识库 · 资料·操作手册')
    fireEvent.click(screen.getByRole('button', { name: '暂不上传' }))
    await waitFor(() => { expect(statePosts).toHaveLength(1) })
    expect(statePosts[0]).toEqual({
      base_id: baseId,
      entries: [{ key: 'local-shared-8:10:0', content_sha256: hashV1, dismissed: true }],
    })

    // Clear in-memory caches while mounted to simulate a fresh renderer reload.
    act(() => {
      for (const listener of [...accountListeners]) listener()
    })
    first.unmount()

    const second = render(
      <CollaborationDeliveryBanner
        turn={makeTurn(9, ['导学案.docx'])}
        sessionId={'local-shared-8' as PropsRuntime<'conversation.chat.turnTail'>['sessionId']}
        t={makeTranslate(zh)}
        onAccountChange={subscribeAccount}
      />,
    )
    await waitFor(() => {
      expect(fetcher.mock.calls.filter(([url]) => url.endsWith('/match-documents'))).toHaveLength(2)
    })
    expect(screen.queryByRole('region')).toBeNull()
    second.unmount()

    localHash = hashV2
    render(
      <CollaborationDeliveryBanner
        turn={makeTurn(9, ['导学案.docx'])}
        sessionId={'local-shared-8' as PropsRuntime<'conversation.chat.turnTail'>['sessionId']}
        t={makeTranslate(zh)}
        onAccountChange={subscribeAccount}
      />,
    )
    await screen.findByText('上传到共享知识库 · 资料·操作手册')
  })
})
