import { beforeEach, describe, expect, it } from 'vitest';

import { i18n } from '@/i18n';
import { extractPlatformBrand, formatTime, getChannelTypeBrand } from './taskCenterUtils';

describe('formatTime', () => {
    beforeEach(async () => {
        await i18n.changeLanguage('zh-CN');
    });

    it('labels the previous local calendar day as yesterday even when less than 24 hours ago', () => {
        const now = new Date(2026, 5, 20, 9, 0);
        const yesterdayEvening = new Date(2026, 5, 19, 22, 0).toISOString();

        expect(formatTime(yesterdayEvening, now)).toBe('昨天');
    });

    it('uses local calendar-day distance instead of elapsed 24-hour buckets', () => {
        const now = new Date(2026, 5, 20, 0, 10);
        const twoCalendarDaysAgo = new Date(2026, 5, 18, 23, 50).toISOString();

        expect(formatTime(twoCalendarDaysAgo, now)).toBe('2天前');
    });

    it('keeps same-day times as clock labels', () => {
        const now = new Date(2026, 5, 20, 9, 0);
        const laterSameDay = new Date(2026, 5, 20, 22, 0).toISOString();

        expect(formatTime(laterSameDay, now)).toBe('22:00');
    });

    it('defaults to the active UI locale', async () => {
        await i18n.changeLanguage('en-US');
        const now = new Date(2026, 5, 20, 9, 0);
        const yesterdayEvening = new Date(2026, 5, 19, 22, 0).toISOString();

        expect(formatTime(yesterdayEvening, now)).toBe('Yesterday');
    });
});

describe('platform brands for session tags', () => {
    it('carries the logo for built-in and promoted platforms in every session key format', () => {
        for (const key of ['agent:a1:feishu:private:u1', 'im:feishu:private:u1']) {
            expect(extractPlatformBrand(key)).toMatchObject({ label: '飞书', icon: expect.any(String) });
        }
        for (const key of ['agent:a1:openclaw:openclaw-weixin:group:g1', 'im:openclaw:openclaw-weixin:group:g1']) {
            expect(extractPlatformBrand(key)).toMatchObject({ label: '微信', icon: expect.any(String) });
        }
        expect(getChannelTypeBrand('openclaw:wecom-openclaw-plugin')).toMatchObject({ label: '企业微信', icon: expect.any(String) });
        expect(getChannelTypeBrand('telegram')).toMatchObject({ label: 'Telegram', icon: expect.any(String) });
    });

    it('falls back to a capitalized name without a logo for unknown platforms', () => {
        expect(getChannelTypeBrand('matrix')).toEqual({ label: 'Matrix' });
    });
});
