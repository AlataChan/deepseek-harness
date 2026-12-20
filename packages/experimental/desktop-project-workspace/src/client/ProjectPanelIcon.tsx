/**
 * Sidebar panel icons for Desktop Project Space and joined Cloud Project entries.
 * @module @deepseek-ai/dsh-experimental-desktop-project-workspace/client/ProjectPanelIcon
 */

import type { SidebarPanelIconOwnerProps } from '@deepseek-ai/dsh-client-ui-sidebar/client'
import {
  IconGlobeOutlineMedium,
  IconGlobeOutlineRegular,
  IconPanelLeftOutlineMedium,
  IconPanelLeftOutlineRegular,
} from '@deepseek-ai/dsh-client-ui-primitives'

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

/**
 * Render the joined Cloud Project icon for direct `sidebar.panellist` entries.
 * @param props - Sidebar panel icon sizing and active state.
 * @returns Cloud project icon element.
 */
export function CloudProjectPanelIcon({ size, active }: SidebarPanelIconOwnerProps) {
  return active
    ? <IconGlobeOutlineMedium size={size} />
    : <IconGlobeOutlineRegular size={size} />
}
