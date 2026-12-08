import { describe, expect, it } from 'vitest';

import { parseInputFileMentions } from './fileMentions';
import {
  buildAgentDisplayToken,
  findAtomicSessionMentionBeforeCaret,
  hydrateRawSessionMentions,
  mergeInputMentionSegments,
  parseInputSessionMentions,
  serializeInputWithSessionMentions,
  upsertSessionMentionBinding,
} from './sessionMentionsInput';

const ID_A = '5e2a9865-28b3-4846-8d50-c3dda95a7a9a';
const ID_B = '80ff9852-2052-4db2-a67a-a4056c2b7c93';
const ID_C = '11223344-5566-7788-99aa-bbccddeeff00';

describe('sessionMentionsInput', () => {
  it('disambiguates duplicate Agent names across teams and round-trips to exact @Session-id tokens', () => {
    const first = upsertSessionMentionBinding([], {
      sessionId: ID_A,
      name: '研发专员',
      teamName: '核心团队',
    });
    expect(first.binding.displayToken).toBe('@研发专员');

    const second = upsertSessionMentionBinding(first.bindings, {
      sessionId: ID_B,
      name: '研发专员',
      teamName: '顾问团队',
    });
    expect(second.binding.displayToken).toBe('@研发专员(顾问团队)');

    const thirdToken = buildAgentDisplayToken('研发专员', second.bindings, ID_C, '顾问团队');
    expect(thirdToken).toBe('@研发专员(11223344)');

    const visible = '请 @研发专员 和 @研发专员(顾问团队) 同步进度';
    const wire = serializeInputWithSessionMentions(visible, second.bindings);
    expect(wire).toBe(`请 @Session-id:${ID_A} 和 @Session-id:${ID_B} 同步进度`);
  });

  it('hydrates raw @Session-id tokens into readable @AgentName while adjusting caret', () => {
    const raw = `请先阅读 @Session-id:${ID_A} 再处理`;
    const hydrated = hydrateRawSessionMentions(
      raw,
      [],
      (id) =>
        id === ID_A
          ? { sessionId: ID_A, name: '项目负责人', teamName: 'AgenTeam', source: 'employee' }
          : null,
      raw.length,
    );

    expect(hydrated.changed).toBe(true);
    expect(hydrated.text).toBe('请先阅读 @项目负责人 再处理');
    expect(hydrated.nextCaret).toBe(hydrated.text.length);
    expect(serializeInputWithSessionMentions(hydrated.text, hydrated.bindings)).toBe(raw);
  });

  it('finds atomic mention before caret and merges agent + file mentions without overlap', () => {
    const { bindings } = upsertSessionMentionBinding([], {
      sessionId: ID_A,
      name: '项目负责人',
      teamName: 'AgenTeam',
    });
    const text = '让 @项目负责人 检查 @src/app.ts 细节';
    const agentMentions = parseInputSessionMentions(text, bindings);
    const fileMentions = parseInputFileMentions(text);

    expect(agentMentions).toHaveLength(1);
    expect(fileMentions).toHaveLength(1);
    expect(findAtomicSessionMentionBeforeCaret(agentMentions[0].end, agentMentions)?.sessionId).toBe(ID_A);
    expect(findAtomicSessionMentionBeforeCaret(agentMentions[0].end + 1, agentMentions)).toBeNull();

    const merged = mergeInputMentionSegments(text, fileMentions, agentMentions);
    expect(merged.map((s) => s.type)).toEqual(['text', 'agent', 'text', 'file', 'text']);
  });
});
