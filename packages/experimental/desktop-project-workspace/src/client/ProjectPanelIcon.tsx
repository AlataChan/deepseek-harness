/**
 * Sidebar panel icon for the Desktop Project Space entry.
 * @module @deepseek-ai/dsh-experimental-desktop-project-workspace/client/ProjectPanelIcon
 */

import type { SidebarPanelIconOwnerProps } from '@deepseek-ai/dsh-client-ui-sidebar/client'
import { IconPanelLeftOutlineMedium, IconPanelLeftOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'

/**
 * Render the Project Space icon for `sidebar.panellist`.
 * @param props - Sidebar panel icon sizing and active state.
 * @returns Panel icon element.
 */
export function ProjectPanelIcon({ size, active }: SidebarPanelIconOwnerProps) {
  return active
    ? <IconPanelLeftOutlineMedium size={size} />
    : <IconPanelLeftOutlineRegular size={size} />
}
