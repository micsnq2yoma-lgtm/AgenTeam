/**
 * SidebarPluginIconStack — Three-card staggered official plugin icon stack
 * (Feishu on top / Notion in middle / GitHub underneath) for the sidebar
 * Dynamic Island plugins trigger.
 *
 * Uses official bundled brand assets directly (never hand-drawn SVGs).
 * Hovering or focusing the parent `.sidebar-island-plugins` button smoothly
 * fans the three tiles out horizontally and levels their rotation via CSS.
 */
import { memo } from 'react';

import githubIconUrl from '@/assets/plugin-icons/github.svg';
import feishuIconUrl from '@/components/ImSettings/assets/feishu.jpeg';
import notionIconUrl from '@/plugin-marketplace/plugins/notion/assets/logo.svg';

const SidebarPluginIconStack = memo(function SidebarPluginIconStack() {
  return (
    <span
      className="sidebar-island-plugin-stack relative inline-block h-6 w-[34px] shrink-0"
      aria-hidden="true"
      data-sidebar-plugin-icon-stack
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
