import { useState } from 'react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { i18n } from '@/i18n';
import { applyProviderEnablementAndOrder, PRESET_PROVIDERS } from '@/config/types';
import ProviderEnableOrderDialog from './ProviderEnableOrderDialog';

const providers = ['deepseek', 'moonshot', 'zhipu'].map(id => PRESET_PROVIDERS.find(p => p.id === id)!);
function Harness({ save = vi.fn() }: { save?: (order: string[], disabled: string[]) => void }) {
  const [order, setOrder] = useState(['deepseek', 'moonshot', 'zhipu']);
  const [disabled, setDisabled] = useState<string[]>([]);
  return <ProviderEnableOrderDialog providers={providers} providerOrderDraft={order}
    disabledProviderDraft={disabled} onProviderOrderDraftChange={setOrder}
    onDisabledProviderDraftChange={setDisabled} onClose={() => {}}
    onSave={() => save(order, disabled)} />;
}
const row = (id: string) => document.querySelector<HTMLElement>(`[data-provider-order-row="${id}"]`)!;
const order = () => [...document.querySelectorAll('[data-provider-order-row]')].map(el => el.getAttribute('data-provider-order-row'));

describe('provider ordering', () => {
  beforeEach(async () => { await i18n.changeLanguage('en-US'); });

  it('lets every provider move, with the ends disabled', () => {
    const save = vi.fn();
    render(<Harness save={save} />);
    expect(order()).toEqual(['deepseek', 'moonshot', 'zhipu']);
    expect(within(row('deepseek')).getByTitle('Move up')).toBeDisabled();
    expect(within(row('zhipu')).getByTitle('Move down')).toBeDisabled();
    fireEvent.click(within(row('zhipu')).getByTitle('Move up'));
    expect(order()).toEqual(['deepseek', 'zhipu', 'moonshot']);
    fireEvent.click(within(row('zhipu')).getByTitle('Move up'));
    expect(order()).toEqual(['zhipu', 'deepseek', 'moonshot']);
    expect(within(row('zhipu')).getByTitle('Move up')).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(save).toHaveBeenCalledWith(['zhipu', 'deepseek', 'moonshot'], []);
  });

  it('keeps enablement separate from order, including disabling all', () => {
    const save = vi.fn();
    render(<Harness save={save} />);
    fireEvent.click(within(row('deepseek')).getByRole('switch'));
    expect(within(row('deepseek')).getByRole('switch')).toHaveAttribute('aria-checked', 'false');
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    const [savedOrder, disabled] = save.mock.calls[0];
    const projected = applyProviderEnablementAndOrder(providers, { providerOrder: savedOrder, disabledProviderIds: disabled });
    expect(projected[0]).toMatchObject({ id: 'deepseek', enabled: false });
    expect(projected.filter(p => p.enabled !== false).map(p => p.id)).toEqual(['moonshot', 'zhipu']);
    fireEvent.click(within(row('deepseek')).getByRole('switch'));
    expect(order()[0]).toBe('deepseek');
    fireEvent.click(screen.getByRole('button', { name: 'Clear all' }));
    expect(screen.getAllByRole('switch').every(el => el.getAttribute('aria-checked') === 'false')).toBe(true);
  });
});
