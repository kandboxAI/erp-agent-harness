/** Browser plugin registering the ERP application as a global main panel. */
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type {} from '@deepseek-ai/dsh-api-session-controller/client'
import type {} from '@deepseek-ai/dsh-api-session-controller/remote'
import type {} from '@deepseek-ai/dsh-api-workspace-controller/client'
import type {} from '@deepseek-ai/dsh-client-resources/client'
import type {} from '@deepseek-ai/dsh-client-ui-chat/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-documentpreview/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { Config } from '../config.ts'
import { ErpPanel, type ErpPanelFace } from './ErpPanel.tsx'
import { ErpAssistant, type ErpAssistantFace } from './ErpAssistant.tsx'
import { ErpPanelIcon } from './ErpPanelIcon.tsx'
import { ErpNavigationController } from './navigation-controller.ts'
import { ErpAssistantController } from './assistant-controller.ts'
import { ErpCredentialBinding } from './credential-binding.ts'
import type { NavigationAck } from '../navigation-contract.ts'
import { en, zh } from './locales.ts'
import { registerPersonalPromptSettings } from './personal-prompt-registration.ts'
import type {} from '@deepseek-ai/dsh-client-ui-deliverables/client'
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
import { MaterialLibrary, type MaterialFace } from './MaterialLibrary.tsx'
import { MaterialDeliveryAction, MaterialLibraryIcon } from './MaterialLibraryEntry.tsx'
import { materialRequest } from './material-library-request.ts'
import { sharedChatResource } from './shared-chat-resource.ts'
import {
  SharedCollaborationSection,
  type SharedCollaborationSectionFace,
} from './SharedCollaborationSection.tsx'
import {
  SharedChatMessageAuthor, SharedChatParticipants, type SharedChatAuthorFace, type SharedChatParticipantsFace,
} from './SharedChatParticipants.tsx'
import { SharedChatAccess, type SharedChatAccessFace } from './SharedChatAccess.tsx'
import {
  CollaborationDeliveryBanner,
  type CollaborationDeliveryFace,
} from './CollaborationDeliveryBanner.tsx'
import { SharedFilePreview } from './SharedFilePreview.tsx'
import { sharedNativeSessions } from './shared-native-session.ts'
import { createMaterialAddToChat } from './material-add-to-chat.ts'

export type { ErpPanelFace, ErpPanelProps } from './ErpPanel.tsx'
export type { ErpWebLocaleKey } from './locales.ts'

/** Services required by the panel, sidebar entry, and startup selection. */
export const inject = ['slots', 'locale', 'layout', 'sessions', 'uiConversation', 'conversation']

const NS = 'erpWeb'
const PANEL_ID = 'erp-web' as MainPanelId

function encodeFileSegment(segment: string): string {
  return encodeURIComponent(segment).replace(/%3A/gi, ':')
}

function sessionFileAddress(sessionId: string, path: string): string {
  const normalized = path.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '')
  return `dsh-resource://file/session/${encodeFileSegment(sessionId)}/${normalized.split('/').map(encodeFileSegment).join('/')}`
}

interface DesktopSessionBridge {
  readonly onErpPreviewInvalidated?: MaterialFace['onPreviewInvalidated']
}
/** Read the Host-injected configuration from the current Web page. */
function browserConfig(): Config {
  const carrier = globalThis as { __DSH_ERP_WEB_CONFIG__?: unknown }
  return Config(carrier.__DSH_ERP_WEB_CONFIG__ ?? {})
}

/**
 * Register the embedded ERP application and select it on a fresh page when configured.
 * @param ctx - Browser plugin context with slots, locale, and layout services.
 */
export function apply(ctx: ClientContext): void {
  const config = browserConfig()
  const t = ctx.locale.bind(NS)
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'ui-erp-web: dictionaries')
  registerPersonalPromptSettings(ctx)
  if ((globalThis as { __DSH_MATERIAL_LIBRARY__?: boolean }).__DSH_MATERIAL_LIBRARY__) {
    ctx.inject(['resources'], (scope) => {
      scope.effect(() => scope.resources.register(sharedChatResource), 'ui-erp-web: shared chat history')
    })
    const panel = 'erp-material-library' as MainPanelId
    const desktop = (globalThis as typeof globalThis & { erpDesktop?: DesktopSessionBridge }).erpDesktop
    const onPreviewInvalidated = desktop?.onErpPreviewInvalidated
    let delivery: ReturnType<NonNullable<MaterialFace['takeDelivery']>>
    const takeDelivery: MaterialFace['takeDelivery'] = () => {
      const selected = delivery
      delivery = undefined
      return selected
    }
    ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
      name: 'sidebar.panellist', id: panel, order: 5, label: () => t('libraryTitle'),
    }, MaterialLibraryIcon))
    ctx.inject(['uiWorkspace', 'workspaces', 'sessions'], (workspace) => {
      const refreshListeners = new Set<(baseId?: string) => void>()
      const notifyRefresh = (baseId?: string): void => {
        for (const listener of refreshListeners) listener(baseId)
      }
      const subscribeRefresh = (listener: (baseId?: string) => void): () => void => {
        refreshListeners.add(listener)
        return () => { refreshListeners.delete(listener) }
      }
      const shared = sharedNativeSessions(workspace, {
        onSessionEngaged: () => { notifyRefresh() },
        onTitleChanged: () => { notifyRefresh() },
      })
      let lastMainSessionId: SessionId | undefined
      const captureMainSession = (): void => {
        const snapshot = workspace.sessions.list.getSnapshot()
        for (const summary of Object.values(snapshot.byId)) {
          if ((summary.retainedBy.mainView ?? 0) > 0 && summary.origin !== 'subagent') {
            lastMainSessionId = summary.id
            return
          }
        }
      }
      captureMainSession()
      workspace.effect(() => workspace.sessions.list.subscribe(captureMainSession), 'ui-erp-web: track active session')
      const createAndOpenSharedSession = async (baseId: string, signal: AbortSignal): Promise<SessionId> => {
        const { path } = await materialRequest<{ path: string }>('collaboration-workspace', { base_id: baseId }, signal)
        signal.throwIfAborted()
        const sessionId = await workspace.sessions.create({ cwd: path })
        signal.throwIfAborted()
        const bound = await materialRequest<{ id: string; title?: string }>('collaboration-bind', {
          base_id: baseId, session_id: sessionId,
        }, signal)
        signal.throwIfAborted()
        return shared.open({
          id: bound.id,
          title: bound.title || t('sharedChatTitle'),
          knowledge_base_id: baseId,
        }, sessionId, { initialEmpty: true, cwd: path })
      }
      const startSharedSession = async (baseId: string): Promise<void> => {
        const signal = workspace.layout.beginNavigation()
        await createAndOpenSharedSession(baseId, signal)
      }
      const addToChat = createMaterialAddToChat({
        sessions: workspace.sessions,
        workspaces: workspace.workspaces,
        layout: workspace.layout,
        uiWorkspace: workspace.uiWorkspace,
        inputFor: actx => ctx.conversation.input.for(actx),
        shared,
        getLastMainSessionId: () => lastMainSessionId,
        createAndOpenSharedSession,
        t,
      })
      if (onPreviewInvalidated) workspace.effect(() => onPreviewInvalidated(shared.invalidate), 'erp shared chat account changes')
      workspace.slots.inject('sidebar.right.tab.document.missing', () => workspace.slots.register({
        name: 'sidebar.right.tab.document.missing', key: 'external', locale: NS,
        inject: sessionId => ({ baseId: shared.baseId(sessionId), onAccountChange: onPreviewInvalidated }),
      }, SharedFilePreview))
      workspace.slots.inject('conversation.session.header.actions', () => workspace.slots.register({
        name: 'conversation.session.header.actions', id: 'erp-shared-chat-participants', order: 5, locale: NS,
        inject: (): SharedChatParticipantsFace => ({
          shared,
          onAccountChange: onPreviewInvalidated,
          openFile: (sessionId, fileName) => {
            const sidebarRight = workspace.get('sidebarRight')
            if (sidebarRight === undefined) return
            const targetId = workspace.sessions.externalExecutionSessionId?.(sessionId as SessionId) ?? sessionId
            sidebarRight.openResource(sessionFileAddress(targetId, fileName))
          },
          canOpenLocalPath: async () => {
            const remote = workspace.get('remote')
            if (remote === undefined) return false
            try {
              const result = await remote.session.canOpenWorkspacePath()
              return result.ok && result.value
            } catch {
              return false
            }
          },
          openLocalPath: async (path, action) => {
            const remote = workspace.get('remote')
            if (remote === undefined) return false
            try {
              const result = await remote.session.openWorkspacePath(action === 'reveal' ? { path, action } : { path })
              return result.ok
            } catch {
              return false
            }
          },
        }),
      }, SharedChatParticipants))
      workspace.slots.inject('conversation.hero.frame', () => workspace.slots.register({
        name: 'conversation.hero.frame', id: 'erp-shared-chat-access', order: -100, locale: NS,
        inject: (): SharedChatAccessFace => ({ onAccountChange: onPreviewInvalidated,
          isShared: id => shared.remoteId(id) !== undefined, openShared: shared.open }),
      }, SharedChatAccess))
      workspace.slots.inject('conversation.chat.message.metadata', () => workspace.slots.register({
        name: 'conversation.chat.message.metadata', id: 'erp-shared-chat-author',
        inject: (): SharedChatAuthorFace => ({ shared }),
      }, SharedChatMessageAuthor))
      workspace.slots.inject('conversation.chat.turnTail', () => workspace.slots.register({
        name: 'conversation.chat.turnTail',
        id: 'erp-shared-collaboration-delivery',
        order: 20,
        locale: NS,
        inject: (): CollaborationDeliveryFace => ({
          resolveCoordinates: (sessionId, seq) =>
            workspace.sessions.resolveExternalEventCoordinates?.(
              sessionId as Parameters<typeof workspace.sessions.registerExternal>[0],
              seq,
            ),
          onAccountChange: onPreviewInvalidated,
        }),
      }, CollaborationDeliveryBanner))
      workspace.slots.inject('sidebar.workspaces.sections', () => workspace.slots.register({
        name: 'sidebar.workspaces.sections',
        id: 'erp-shared-collaboration',
        order: 100,
        locale: NS,
        inject: (): SharedCollaborationSectionFace => ({
          openShared: shared.open,
          startSharedSession,
          onAccountChange: onPreviewInvalidated,
          subscribeRefresh,
        }),
      }, SharedCollaborationSection))
      workspace.slots.inject('main', () => workspace.slots.register({
        name: 'main', key: panel, locale: NS, inject: (): MaterialFace => ({
          takeDelivery,
          startSharedSession,
          addToChat,
          ...(onPreviewInvalidated === undefined ? {} : { onPreviewInvalidated }),
          openSession: (sessionId) => {
            const target = sessionId as Parameters<typeof workspace.sessions.registerExternal>[0]
            workspace.uiWorkspace.openSession(workspace.sessions.externalOwnerOf?.(target) ?? target)
          },
        }),
      }, MaterialLibrary))
    })
    ctx.slots.inject('deliverables.file.actions', () => ctx.slots.register({
      name: 'deliverables.file.actions', id: 'erp-save-material', locale: NS,
      inject: () => ({ openLibrary: (actionUrl: string, sourceSessionId?: string) => {
        const query = new URL(actionUrl, location.href).searchParams
        const sessionId = query.get('sessionId')
        if (!sessionId || !query.has('seq') || !query.has('index')) return
        delivery = {
          sessionId,
          seq: Number(query.get('seq')),
          index: Number(query.get('index')),
          ...(sourceSessionId ? { sourceSessionId } : {}),
        }
        ctx.layout.selectPanel(panel)
      } }),
    }, MaterialDeliveryAction))
  }
  if (config.settingsOnly) return
  const navigation = new ErpNavigationController(ctx.layout, PANEL_ID)
  const assistant = new ErpAssistantController(ctx)
  const credentialBinding = new ErpCredentialBinding(assistant.state)

  ctx.effect(() => navigation.start(), 'ui-erp-web: navigation stream')
  ctx.effect(() => assistant.start(), 'ui-erp-web: quick assistant')
  ctx.effect(() => credentialBinding.start(), 'ui-erp-web: ERP credential binding')
  ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
    name: 'sidebar.panellist',
    id: PANEL_ID,
    order: -10,
    label: () => t('panel'),
    locale: NS,
  }, ErpPanelIcon))
  ctx.slots.inject('shell.overlay', () => ctx.slots.register({
    name: 'shell.overlay',
    id: 'erp-assistant',
    order: 10,
    locale: NS,
    inject: (): ErpAssistantFace => ({
      hooks: { assistant: assistant.state },
      openAssistant: () => { assistant.open() },
      closeAssistant: () => { assistant.close() },
      openConversation: () => { assistant.openConversation() },
      sendAssistantPrompt: async (prompt, includeErpContext) => {
        await credentialBinding.reconcile(true)
        await assistant.send(prompt, includeErpContext)
      },
    }),
  }, ErpAssistant))
  ctx.slots.inject('main', () => {
    const dispose = ctx.slots.register({
      name: 'main',
      key: PANEL_ID,
      locale: NS,
      inject: (): ErpPanelFace => ({
        url: config.url,
        hooks: { navigation: navigation.state },
        acknowledgeNavigation: (ack: NavigationAck) => navigation.acknowledge(ack),
        openAssistant: () => { assistant.open() },
        updatePageContext: (context) => { assistant.setPageContext(context) },
        updateCredential: accessToken => credentialBinding.update(accessToken),
      }),
    }, ErpPanel)
    if (config.openOnStartup) ctx.layout.selectPanel(PANEL_ID)
    return dispose
  })
}
