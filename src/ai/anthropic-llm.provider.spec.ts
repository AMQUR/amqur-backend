import { AnthropicLlmProvider } from './anthropic-llm.provider';

type Req = { tool_choice?: { type: string }; tools?: unknown[] };

function make(replies: Array<Record<string, unknown>>) {
  const p = new AnthropicLlmProvider({ get: () => undefined } as never);
  const create = jest.fn(async (_req: Req) => replies.shift());
  (p as unknown as { client: unknown }).client = { messages: { create } };
  return { p, create };
}
const toolUse = (id: string) => ({
  stop_reason: 'tool_use',
  usage: { input_tokens: 10, output_tokens: 5 },
  content: [
    { type: 'text', text: 'Let me check.' },
    { type: 'tool_use', id, name: 'lookup', input: {} },
  ],
});
const answer = {
  stop_reason: 'end_turn',
  usage: { input_tokens: 10, output_tokens: 5 },
  content: [{ type: 'text', text: 'Here is the answer.' }],
};
const params = {
  messages: [{ role: 'user' as const, content: 'hi' }],
  localTools: [
    {
      name: 'lookup',
      description: 'Looks something up.',
      inputSchema: { type: 'object', properties: {} },
      run: async () => 'found',
    },
  ],
};

describe('AnthropicLlmProvider tool rounds', () => {
  it('leaves tool choice to the model while rounds remain', async () => {
    const { p, create } = make([toolUse('a'), answer]);
    const r = await p.generate(params);
    expect(r.text).toBe('Here is the answer.');
    expect(create.mock.calls.map(([q]) => q.tool_choice)).toEqual([
      undefined,
      undefined,
    ]);
  });

  it('forbids tool use on the last round so the reply ends in an answer', async () => {
    const { p, create } = make([
      toolUse('a'),
      toolUse('b'),
      toolUse('c'),
      toolUse('d'),
      answer,
    ]);
    const r = await p.generate(params);
    expect(create).toHaveBeenCalledTimes(5);
    const choices = create.mock.calls.map(([q]) => q.tool_choice);
    expect(choices.slice(0, 4)).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
    expect(choices[4]).toEqual({ type: 'none' });
    // The tool definitions stay on the request: earlier turns reference them.
    expect(create.mock.calls[4][0].tools).toHaveLength(1);
    expect(r.text).toBe('Here is the answer.');
    expect(r.toolsUsed).toEqual(['lookup', 'lookup', 'lookup', 'lookup']);
  });

  it('sends no tool choice when the call has no tools', async () => {
    const { p, create } = make([answer]);
    await p.generate({ messages: params.messages });
    expect(create.mock.calls[0][0].tool_choice).toBeUndefined();
  });
});
