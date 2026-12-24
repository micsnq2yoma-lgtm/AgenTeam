import { createContext, useContext } from 'react';

/**
 * Presentation admission owned by MessageList. Reaches both Footer StatusTimer
 * and TurnProcessHeader so hidden Tabs / minimized windows never keep polling
 * intervals or CSS animations alive. Defaults to `true` for standalone renders.
 */
export const MessageListPresentationContext = createContext(true);

export function useMessageListCanPresent(): boolean {
  return useContext(MessageListPresentationContext);
}
