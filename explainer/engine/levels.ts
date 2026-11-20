/**
 * Who a video is for. Dependency-free: shared by the studio's picker, the API and the pipeline's prompts.
 * Beginner is the default and keeps the original behaviour.
 */
export const LEVELS = ['beginner', 'intermediate', 'advanced'] as const;
export type Level = (typeof LEVELS)[number];
export const isLevel = (v: unknown): v is Level => LEVELS.includes(v as Level);

export const LEVEL_META: Record<Level, { name: string; who: string; audience: string }> = {
  beginner: {
    name: 'Beginner',
    who: 'New to the topic. Everyday words, one example, no jargon.',
    audience: 'Write for someone who has never heard of this topic (rule 16).',
  },
  intermediate: {
    name: 'Intermediate',
    who: 'Knows the field’s basics. Goes into how it works and the trade-offs.',
    audience: [
      'Audience: intermediate learners. They know the basics of the field (for tech: what a server, an API, a database and the cloud are) but not this topic.',
      'Use the field\'s common words without explaining them; explain each term that belongs to this topic once, briefly, when it first comes up.',
      'Go one level deeper than an introduction: how it works inside, when to use it, and the main trade-off. Keep one everyday example if it helps, but do not over-explain.',
    ].join(' '),
  },
  advanced: {
    name: 'Advanced',
    who: 'Practitioners. Precise terms, internals, limits and numbers.',
    audience: [
      'Audience: advanced learners, people who already work with this kind of technology.',
      'Use precise technical terms without defining the standard ones; define only what is new or specific to this topic.',
      'Skip the introduction they already know. Spend the time on internals, design decisions, limits, real numbers, failure modes and when not to use it.',
      'Still one clear idea per video, spoken in natural sentences, with diagrams that carry the detail.',
    ].join(' '),
  },
};

/** The audience line every prompt (research, writing, the plain-language reader) gets. */
export const audienceNote = (level: Level | undefined) => LEVEL_META[isLevel(level) ? level : 'beginner'].audience;
