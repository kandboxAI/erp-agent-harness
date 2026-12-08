/** Knowledge reference presentation in the shared user-text pipeline. */
import type { UserTextNodeProps, UserTextRule } from '@deepseek-ai/dsh-client-ui-conversation/client'
import { ReferenceChip } from '@deepseek-ai/dsh-client-ui-primitives'

declare module '@deepseek-ai/dsh-client-ui-conversation/client' {
  interface UserTextDataMap {
    knowledge: { readonly label: string }
    knowledgeDoc: { readonly label: string; readonly scope: 'shared' | 'personal'; readonly documentId: string }
  }
}

/** Recognize a complete knowledge-base wire reference before generic file matching. */
export const knowledgeReferenceRule: UserTextRule<'knowledge'> = {
  id: 'knowledge', order: 20,
  match(text, from) {
    const pattern = /@\[((?:\\.|[^\]\\\n])+)\]\(knowledge-base:(?:personal|[0-9a-f-]{36})\)/gu
    pattern.lastIndex = from
    const match = pattern.exec(text)
    return match === null ? undefined : {
      id: 'knowledge', start: match.index, end: match.index + match[0].length,
      data: { label: (match[1] as string).replace(/\\([\\\]])/gu, '$1') },
    }
  },
}

/** Recognize a complete knowledge-document wire reference before generic file matching. */
export const knowledgeDocReferenceRule: UserTextRule<'knowledgeDoc'> = {
  id: 'knowledgeDoc', order: 20,
  match(text, from) {
    const pattern = /@\[((?:\\.|[^\]\\\n])+)\]\(knowledge-doc:(shared|personal):([0-9a-f-]{36})\)/gu
    pattern.lastIndex = from
    const match = pattern.exec(text)
    return match === null ? undefined : {
      id: 'knowledgeDoc', start: match.index, end: match.index + match[0].length,
      data: {
        label: (match[1] as string).replace(/\\([\\\]])/gu, '$1'),
        scope: match[2] === 'personal' ? 'personal' : 'shared',
        documentId: match[3] as string,
      },
    }
  },
}

/** Render the user-facing name without exposing its internal reference identifier. */
export function KnowledgeReference({ node }: UserTextNodeProps<'knowledge'>) {
  return <ReferenceChip appearance="knowledge" label={node.data.label} title={node.data.label} />
}

/** Render the referenced knowledge document name with the knowledge-domain glyph. */
export function KnowledgeDocReference({ node }: UserTextNodeProps<'knowledgeDoc'>) {
  return <ReferenceChip appearance="knowledge" label={node.data.label} title={node.data.label} />
}
