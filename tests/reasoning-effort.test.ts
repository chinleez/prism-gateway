import { describe, expect, it } from 'vitest';
import { openAIToAnthropic } from '../server/gateway/anthropic.js';
import { anthropicToOpenAIRequest as anthropicToOpenAI } from '../server/gateway/openai-to-anthropic.js';

describe('reasoning effort cross-protocol mapping', () => {
  it('maps OpenAI reasoning_effort onto Anthropic thinking budget with safe max_tokens', () => {
    const high = openAIToAnthropic(
      { model: 'm', messages: [{ role: 'user', content: 'hi' }], reasoning_effort: 'high' } as any,
      'claude-sonnet',
      false,
    );
    expect(high.thinking).toEqual({ type: 'enabled', budget_tokens: 8192 });
    expect(high.max_tokens).toBeGreaterThanOrEqual(8192 + 2048);

    const medium = openAIToAnthropic(
      { model: 'm', messages: [{ role: 'user', content: 'hi' }], reasoning_effort: 'medium', temperature: 0.3 } as any,
      'claude-sonnet',
      false,
    );
    expect(medium.thinking).toEqual({ type: 'enabled', budget_tokens: 4096 });
    expect(medium.temperature).toBeUndefined(); // Anthropic requires default temperature when thinking is enabled

    const none = openAIToAnthropic(
      { model: 'm', messages: [{ role: 'user', content: 'hi' }], reasoning: { effort: 'none' } } as any,
      'claude-sonnet',
      false,
    );
    expect(none.thinking).toEqual({ type: 'disabled' });
    expect(none.max_tokens).toBe(4096);

    const plain = openAIToAnthropic(
      { model: 'm', messages: [{ role: 'user', content: 'hi' }] } as any,
      'claude-sonnet',
      false,
    );
    expect(plain.thinking).toBeUndefined();
    expect(plain.max_tokens).toBe(4096);
  });

  it('keeps explicit max_tokens valid when thinking budget is larger', () => {
    const out = openAIToAnthropic(
      { model: 'm', messages: [{ role: 'user', content: 'hi' }], reasoning_effort: 'low', max_tokens: 1024 } as any,
      'claude-sonnet',
      false,
    );
    expect(out.max_tokens).toBe(4096);
    expect(out.thinking).toEqual({ type: 'enabled', budget_tokens: 2048 });

    const explicitBudget = openAIToAnthropic(
      { model: 'm', messages: [{ role: 'user', content: 'hi' }], reasoning: { budget_tokens: 3000 } } as any,
      'claude-sonnet',
      false,
    );
    expect(explicitBudget.thinking).toEqual({ type: 'enabled', budget_tokens: 3072 });
    expect(explicitBudget.max_tokens).toBeGreaterThan(3072);
  });

  it('maps Anthropic thinking budget / output_config.effort onto OpenAI reasoning_effort', () => {
    const req = (extra: Record<string, unknown>) =>
      anthropicToOpenAI(
        { model: 'm', max_tokens: 1024, messages: [{ role: 'user', content: 'hi' }], ...extra } as any,
        'gpt-5',
        false,
      );
    expect(req({ thinking: { type: 'enabled', budget_tokens: 1024 } }).reasoning_effort).toBe('low');
    expect(req({ thinking: { type: 'enabled', budget_tokens: 4096 } }).reasoning_effort).toBe('medium');
    expect(req({ thinking: { type: 'enabled', budget_tokens: 12000 } }).reasoning_effort).toBe('high');
    expect(req({ output_config: { effort: 'max' } }).reasoning_effort).toBe('high');
    expect(req({ output_config: { effort: 'low' }, thinking: { type: 'enabled', budget_tokens: 9000 } }).reasoning_effort).toBe('high');
    expect(req({ thinking: { type: 'disabled' } }).reasoning_effort).toBe('low');
    expect(req({}).reasoning_effort).toBeUndefined();
  });
});
