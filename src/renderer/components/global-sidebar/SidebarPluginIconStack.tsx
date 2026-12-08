/**
 * SidebarPluginIconStack — Three official plugin icon tiles
 * (Feishu / Notion / GitHub) displayed side-by-side in expanded state by
 * default for the sidebar footer plugins trigger.
 *
 * Uses official bundled brand assets directly (never hand-drawn SVGs).
 * Hovering or focusing the parent `.sidebar-island-plugins` button adds a
 * subtle vertical lift, while account scroll expansion gracefully compacts
 * spacing so the footer row never overflows or clips.
 */
import { memo } from 'react';

import githubIconUrl from '@/assets/plugin-icons/github.svg';
import feishuIconUrl from '@/components/ImSettings/assets/feishu.jpeg';
import notionIconUrl from '@/plugin-marketplace/plugins/notion/assets/logo.svg';

const SidebarPluginIconStack = memo(function SidebarPluginIconStack() {
  return (
    <span
      className="sidebar-island-plugin-stack relative inline-block h-6 w-[68px] shrink-0"
      aria-hidden="true"
      data-sidebar-plugin-icon-stack
      data-plugin-stack-expanded="true"
    >
      <span
        className="sidebar-island-plugin-tile sidebar-island-tile-feishu z-30"
        data-plugin-stack-tile="feishu"
      >
        <img
          src={feishuIconUrl}
          alt=""
          draggable={false}
          className="h-[15px] w-[15px] rounded-[3px] object-cover"
        />
      </span>
      <span
        className="sidebar-island-plugin-tile sidebar-island-tile-notion z-20"
        data-plugin-stack-tile="notion"
      >
        <img
          src={notionIconUrl}
          alt=""
          draggable={false}
          className="h-[13px] w-[13px] object-contain"
        />
      </span>
      <span
        className="sidebar-island-plugin-tile sidebar-island-tile-github z-10"
        data-plugin-stack-tile="github"
      >
        <img
          src={githubIconUrl}
          alt=""
          draggable={false}
          className="h-[13px] w-[13px] object-contain"
        />
      </span>
    </span>
  );
});

export default SidebarPluginIconStack;
