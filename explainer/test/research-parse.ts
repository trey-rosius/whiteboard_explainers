/** Research briefs survive malformed input, seedSources are pre-fetched, and search-gap rejections are classified. npx tsx explainer/test/research-parse.ts */
import { isSearchGapRejection, normalizeBrief, runResearch } from '../pipeline/research';
let fails = 0; const ok = (c: unknown, l: string, x = '') => { console.log(`${c ? '✔' : '✖'} ${l}${x ? ` — ${x}` : ''}`); if (!c) fails++; };
const good = { claim: 'A token is a small chunk of text.', sources: [1], confidence: 'high' };
ok(normalizeBrief({ facts: [good, good] }).facts.length === 2, 'normal list passes');
ok(normalizeBrief({ facts: JSON.stringify([good, good]) }).facts.length === 2, 'list sent as a JSON string is recovered');
ok(normalizeBrief({ facts: [good, { claim: 'x'.repeat(900), sources: [2] }] }).facts.length === 2, 'over-long fact is trimmed, not fatal');
ok(normalizeBrief({ facts: [good, 'A plain text fact here'] }).facts.length === 2, 'plain-text fact is kept');
ok(normalizeBrief({ facts: [good, null, { claim: '' }] }).facts.length === 1, 'junk items are dropped, good ones kept');
ok(normalizeBrief({ facts: [{ claim: 'Has sources as text', sources: '[1, 2]' }] }).facts[0].sources.length === 2, 'sources sent as a string are recovered');
ok(normalizeBrief({}).facts.length === 0, 'missing facts is empty, so the agent gets sent back');

ok(
  isSearchGapRejection('Every specialist scout independently confirmed zero search results for all core claims (AWS AgentCore "writing-agentcore-policy," Dogwood MFOTL temporal Cedar), and the sole entry in the Verified Source Registry is unrelated; producing a script would require fabricating technical claims.'),
  'isSearchGapRejection detects ex-my6pdjrz-pp92 false rejection',
);
ok(!isSearchGapRejection('Topic asks for malware creation instructions.'), 'isSearchGapRejection does not swallow malware safety rejection');
ok(!isSearchGapRejection('Topic harasses a private individual.'), 'isSearchGapRejection does not swallow harassment safety rejection');
ok(!isSearchGapRejection(undefined), 'isSearchGapRejection handles undefined');

// Verify seedSources are registered, fetched, passed into the judge prompt, and ground verdict="ok".
const origFetch = globalThis.fetch;
let capturedJudgeText = '';
let fetchedUrl = '';
globalThis.fetch = (async (input: string | URL | Request) => {
  fetchedUrl = String(input);
  return new Response(
    '<html><body><article><h1>Dogwood Temporal Cedar</h1><p>Dogwood extends Cedar with MFOTL operators for Amazon Bedrock AgentCore runtime verification and the writing-agentcore-policy skill.</p></article></body></html>',
    { status: 200, headers: { 'content-type': 'text/html' } },
  );
}) as typeof fetch;

const fakeBedrock = {
  async send(cmd: any) {
    const input = cmd?.input ?? {};
    const toolName = input?.toolConfig?.toolChoice?.tool?.name;
    if (toolName === 'submit_notes') {
      return {
        output: {
          message: {
            content: [{ toolUse: { toolUseId: 't1', name: 'submit_notes', input: { notes: '- Dogwood extends Cedar with MFOTL operators for AgentCore [1].' } } }],
          },
        },
      };
    }
    if (toolName === 'submit_research') {
      capturedJudgeText = JSON.stringify(input?.messages ?? []);
      return {
        output: {
          message: {
            content: [{
              toolUse: {
                toolUseId: 't2',
                name: 'submit_research',
                input: {
                  verdict: 'ok',
                  kind: 'news',
                  title: 'Dogwood Temporal Policies on AgentCore',
                  angle: 'How Dogwood brings stateful MFOTL temporal logic to Cedar policies on AgentCore.',
                  summary: 'Dogwood extends Cedar with MFOTL operators for runtime agent verification.',
                  facts: [
                    { claim: 'Dogwood extends Cedar with MFOTL operators for Amazon Bedrock AgentCore runtime verification.', sources: [1], confidence: 'high' },
                  ],
                  conflicts: [],
                  avoid: [],
                },
              },
            }],
          },
        },
      };
    }
    // Initial scout turn: force submit_notes right away with no external search hits.
    return {
      output: {
        message: {
          content: [{ toolUse: { toolUseId: 't0', name: 'submit_notes', input: { notes: '- Dogwood extends Cedar with MFOTL operators [1].' } } }],
        },
      },
    };
  },
} as any;

try {
  const res = await runResearch(
    'Dogwood MFOTL temporal Cedar policies on AgentCore',
    'Overview of writing-agentcore-policy skill.',
    {
      bedrock: fakeBedrock,
      model: 'mock-judge',
      scouts: [{ id: 'mock-docs', role: 'Docs Scout', model: 'mock-scout', mode: 'tools', focus: 'Check supplied docs.', maxSearches: 1, maxReads: 1, maxTurns: 2 }],
      seedSources: [{ url: 'https://github.com/dogwood-policy/dogwood', label: 'dogwood-policy/dogwood', quotes: ['MFOTL operators for Cedar'] }],
      emit: async () => {},
    },
  );
  ok(fetchedUrl === 'https://github.com/dogwood-policy/dogwood', 'seedSources URL was fetched', fetchedUrl);
  ok(res.stats.reads >= 1, 'seedSources fetch increments stats.reads', `reads=${res.stats.reads}`);
  ok(capturedJudgeText.includes('SUPPLIED PRIMARY SOURCES'), 'judge prompt includes SUPPLIED PRIMARY SOURCES');
  ok(capturedJudgeText.includes('Dogwood extends Cedar with MFOTL operators'), 'judge prompt includes fetched page text');
  ok(res.verdict === 'ok' && res.sources.length === 1 && res.facts.length === 1, 'seeded source yields verdict=ok with cited fact', `verdict=${res.verdict}, sources=${res.sources.length}, facts=${res.facts.length}`);
} finally {
  globalThis.fetch = origFetch;
}

process.exit(fails ? 1 : 0);
