/** Client-safe UI slot declarations for Persistent Assistants without pulling Host remote types. */

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface SlotMap {
    /**
     * Header action buttons rendered alongside the assistant directory toolbar.
     * Pass an `id` and optional `order`; registrants receive standard slot runtime
     * props and own their dialogs, copy, and failure states. Absence leaves only
     * the built-in directory controls.
     */
    'assistants.directory.actions': { kind: 'list'; scope: 'root'; owner: Record<never, never> }
    /** Cross-plugin action buttons/badges rendered inside an employee profile detail drawer. */
    'assistants.detail.actions': {
      kind: 'list'
      scope: 'root'
      owner: {
        readonly profileId: string
        readonly profileName: string
        readonly revision: number
      }
    }
    /** Cross-plugin action buttons/badges rendered in a standing team header. */
    'assistants.team.header.actions': {
      kind: 'list'
      scope: 'root'
      owner: {
        readonly teamId: string
        readonly teamName: string
        readonly revision: number
        readonly templateId?: string | undefined
        readonly sharedWorkspaceId?: string | undefined
      }
    }
  }
}

export {}
