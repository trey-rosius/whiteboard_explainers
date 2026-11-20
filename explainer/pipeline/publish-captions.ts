/**
 * Description and hashtags for posting a finished video, written from its final script. Used when a video skipped the
 * fact-check (rebuilds and hand-fixed scripts), whose description would otherwise be empty or describe an older draft.
 */
import { BedrockRuntimeClient, ConverseCommand } from '@aws-sdk/client-bedrock-runtime';

export const CAPTION_MODEL = process.env.BEDROCK_MODEL_ID ?? 'us.anthropic.claude-sonnet-4-6';

const SYSTEM = [
  'You write the post text for a short educational video, from its final narration.',
  'Description: 2 to 3 complete, natural sentences a viewer reads under the video. Say what they will learn and why it matters.',
  'Use only facts that are in the narration: no new numbers, names or claims. Money in US dollars. Plain words, no hype, no emoji, no hashtags, no "In this video".',
  'Hashtags: 3 to 6, without #, relevant to the topic, a mix of broad and specific.',
].join('\n');

/** The spoken words of a spec, scene by scene, with cue markers removed. */
export function narrationText(spec: { title?: string; scenes?: Array<{ narration?: string }> }): string {
  return (spec.scenes ?? []).map((s) => (s.narration ?? '').replace(/\{[^}]*\}/g, '').replace(/\s+/g, ' ').trim()).filter(Boolean).join('\n');
}

export async function writePostCaptions(bedrock: BedrockRuntimeClient, spec: { title?: string; scenes?: Array<{ narration?: string }> }) {
  const res = await bedrock.send(new ConverseCommand({
    modelId: CAPTION_MODEL,
    system: [{ text: SYSTEM }],
    messages: [{ role: 'user', content: [{ text: `TITLE: ${spec.title ?? ''}\n\nNARRATION:\n${narrationText(spec)}` }] }],
    inferenceConfig: { maxTokens: 800, temperature: 0.3 },
    toolConfig: {
      tools: [{ toolSpec: { name: 'submit_post_text', description: 'The description and hashtags for posting the video.', inputSchema: { json: {
        type: 'object',
        properties: { description: { type: 'string' }, hashtags: { type: 'array', items: { type: 'string' } } },
        required: ['description', 'hashtags'],
      } } } }],
      toolChoice: { tool: { name: 'submit_post_text' } },
    },
  }));
  const out: any = res.output?.message?.content?.find((c) => c.toolUse)?.toolUse?.input ?? {};
  const hashtags = (Array.isArray(out.hashtags) ? out.hashtags : [])
    .map((h: unknown) => String(h).replace(/^#+/, '').replace(/[^\p{L}\p{N}_]/gu, '')).filter(Boolean).slice(0, 8);
  return { description: String(out.description ?? '').trim().slice(0, 1000), hashtags };
}
