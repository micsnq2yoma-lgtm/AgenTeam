/**
 * WorkspaceIcon — renders a project's avatar: one rounded-square head in the
 * project's chosen style and character (see `assets/workspace-icons`). Any
 * stored value that is not a current avatar ID renders as the default.
 */

import { memo, useId } from 'react';

import { resolveWorkspaceAvatar } from '@/assets/workspace-icons';
import { avatarArt } from '@/assets/workspace-icons/avatarArt';

interface WorkspaceIconProps {
    icon?: string;
    size?: number;
    className?: string;
}

export default memo(function WorkspaceIcon({ icon, size = 24, className = '' }: WorkspaceIconProps) {
    // SVG paint servers are document-global; React IDs contain characters that
    // `url(#…)` references do not accept, so keep only the safe ones.
    const uid = `wa${useId().replace(/[^a-zA-Z0-9_-]/g, '')}`;
    const avatar = resolveWorkspaceAvatar(icon);
    const art = avatarArt(avatar.style, avatar.character, uid);
    return (
        <svg
            xmlns="http://www.w3.org/2000/svg"
            viewBox={art.viewBox}
            width={size}
            height={size}
            fill="none"
            aria-hidden="true"
            focusable="false"
            shapeRendering={art.pixelated ? 'crispEdges' : undefined}
            className={`shrink-0${className ? ` ${className}` : ''}`}
            style={art.color ? { color: art.color } : undefined}
            data-workspace-icon={avatar.id}
        >
            {art.content}
        </svg>
    );
});
