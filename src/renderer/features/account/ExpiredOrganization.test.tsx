import { fireEvent, render, screen } from '@testing-library/react';
import { createRef } from 'react';
import { expect, it, vi } from 'vitest';
import { CUSTOM_EVENTS } from '../../../shared/constants';
import { GroupedModelList } from '../../components/GroupedModelList';
import { ChatModelPickerPopover } from '../../components/chat-input/ChatModelPickerPopover';
import { ExpiredOrganizations } from './ExpiredOrganization';

vi.mock('./useAccount', () => ({
  useAccount: () => ({ status: { state: 'needsRelogin', teams: [{ id: '1', slug: 'lab', name: 'Example Lab' }] } }),
}));

it('keeps the org name and login action without exposing stale or same-ID models', () => {
  const login = vi.fn();
  window.addEventListener(CUSTOM_EVENTS.OPEN_ACCOUNT_LOGIN, login);
  const props = {
    selectedGroupId: 'org:lab', selectedModelId: 'same',
    groups: ['other', 'org:lab'].map(id => ({
      id, name: id, iconVendorHint: '', models: [{
        id: 'same', name: 'Wrong model', groupId: id, groupName: id, select: vi.fn(), effortChoices: null,
      }],
    })),
  };
  const view = render(<ExpiredOrganizations />);
  expect(screen.getByText('Example Lab')).toBeVisible();
  fireEvent.click(screen.getByRole('button'));
  expect(login).toHaveBeenCalledTimes(1);
  window.removeEventListener(CUSTOM_EVENTS.OPEN_ACCOUNT_LOGIN, login);
  view.rerender(<GroupedModelList {...props} onDismiss={vi.fn()} />);
  expect(screen.getByText('Example Lab')).toBeVisible();
  expect(screen.queryByText('Wrong model')).toBeNull();
  view.rerender(<ChatModelPickerPopover {...props} open anchorRef={createRef<HTMLButtonElement>()}
    onClose={vi.fn()} reasoningEffort="default" showProviderSettings={false} onOpenProviderSettings={vi.fn()} />);
  expect(screen.getAllByText('Example Lab').length).toBeGreaterThan(0);
  expect(screen.queryByText('Wrong model')).toBeNull();
});
