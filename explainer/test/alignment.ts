/**
 * Accuracy of transcript alignment. Offline cases always run; with ELEVENLABS_API_KEY (--env-file=.env) it also
 * measures Scribe-based timings against ElevenLabs' exact character timings for the same generated speech.
 */
import { alignFromChars, alignTranscript, cutWav, findRestarts, missingEnding, parseNarration, wavDuration, type TranscriptWord } from '../engine/narration';

let fails = 0;
const ok = (c: unknown, l: string, x = '') => { console.log(`${c ? '✔' : '✖'} ${l}${x ? ` — ${x}` : ''}`); if (!c) fails++; };
const fake = (text: string, wps = 2.5): TranscriptWord[] => text.split(/\s+/).map((w, i) => ({ text: w, start: i / wps, end: (i + 0.8) / wps }));
const monotonic = (ws: Array<{ start: number }>) => ws.every((w, i) => !i || w.start >= ws[i - 1].start);
const script = 'Every request {req} lands on one database, and at ten thousand {load} requests a second it falls over {bad}.';
const P = parseNarration(script);
const cueTime = (r: ReturnType<typeof alignTranscript>, cue: string) => r.words[P.cues[cue]]?.start ?? -1;

const exact = alignTranscript(P.tokens, fake(P.spokenText), 10);
ok(exact.coverage === 1 && exact.words.length === P.tokens.length, 'read exactly: every word matched');
const heard = alignTranscript(P.tokens, fake('Every request lands on one database, and at 10,000 requests a second it falls over.'), 10);
ok(heard.words.length === P.tokens.length && monotonic(heard.words), 'number written as digits: one token per script word, still in order', `coverage ${heard.coverage.toFixed(2)}`);
const heardWords = fake('Every request lands on one database, and at 10,000 requests a second it falls over.');
ok(Math.abs(cueTime(heard, 'load') - heardWords.find((w) => w.text === 'requests' && w.start > 2)!.start) < 1.2, 'cue after the number stays near its real time');
ok(P.cues.bad === P.tokens.length, 'a cue before final punctuation means end of narration');
const adlib = alignTranscript(P.tokens, fake('Okay so every single request lands on just one database, and um at ten thousand requests a second it basically falls over.'), 12);
ok(adlib.coverage > 0.9 && monotonic(adlib.words), 'ad-libs and fillers tolerated', `coverage ${adlib.coverage.toFixed(2)}`);
const skipped = alignTranscript(P.tokens, fake('Every request lands on one database and it falls over.'), 8);
ok(skipped.words.length === P.tokens.length && monotonic(skipped.words) && skipped.missing.includes('thousand'), 'skipped words are interpolated and reported', skipped.missing.join(' '));
const wrong = alignTranscript(P.tokens, fake('The quick brown fox jumps over a lazy dog near the riverbank every morning.'), 8);
ok(wrong.coverage < 0.5, 'wrong recording is detectable', `coverage ${wrong.coverage.toFixed(2)}`);
const silent = alignTranscript(P.tokens, [], 6);
ok(silent.coverage === 0 && silent.words.length === P.tokens.length && monotonic(silent.words), 'empty transcript does not crash');
ok(alignTranscript([], fake('hello there'), 2).coverage === 1, 'scene without narration does not crash');

// Re-read mistakes: cut the false start, keep everything else.
const LINE = parseNarration('Most teams fall into one of two traps. The first is assisted development, where humans still own the planning.');
const said = (r: ReturnType<typeof findRestarts>) => r.transcript.map((w) => w.text).join(' ');
const clean = LINE.spokenText;
const none = findRestarts(LINE.tokens, fake(clean), 10);
ok(none.cuts.length === 0, 'clean reading: nothing cut');
const sentenceAgain = findRestarts(LINE.tokens, fake('Most teams fall into one of two traps. The first is assistant, sorry. The first is assisted development, where humans still own the planning.'), 20);
ok(sentenceAgain.cuts.length === 1 && said(sentenceAgain) === clean, 'sentence re-read after a slip: first attempt cut', sentenceAgain.cuts[0]?.said);
const opening = findRestarts(LINE.tokens, fake(`Most teems fell. ${clean}`), 20);
ok(opening.cuts.length === 1 && opening.cuts[0].from === 0 && said(opening) === clean, 'slip in the first sentence: cut from the very start', opening.cuts[0]?.said);
const twice = findRestarts(LINE.tokens, fake(`Most teams fall into one of two traps. The first is assisted. Most teams fall into one of two traps. The first is assisted development, where humans still own the planning. ${clean}`), 40);
ok(said(twice) === clean, 'whole scene read again: the last reading is what stays', `${twice.cuts.length} cut(s)`);
const slips = findRestarts(LINE.tokens, fake('Most teams fall in. Most teams fall into one of two traps. The first is assisted develop, assisted development, where humans still still own the planning.'), 20);
ok(said(slips) === clean && slips.cuts.length === 3, 'several slips in one take: each is cut', slips.cuts.map((c) => c.said).join(' | '));
const kept = findRestarts(LINE.tokens, fake('Okay so most teams basically fall into one of just two traps. The first is um assisted development, where humans still own all the planning.'), 20);
ok(kept.cuts.length === 0, 'ad-libs and fillers are not re-reads: nothing cut', kept.cuts.map((c) => c.said).join(' | '));
const DIGITS = parseNarration('At ten thousand requests a second, published on July thirty-first, it falls over.');
ok(findRestarts(DIGITS.tokens, fake('At 10,000 requests a second, published on July 31st, it falls over.'), 10).cuts.length === 0, 'numbers transcribed as digits: nothing cut');
// A pronounced number ("2017" said as "twenty seventeen") is transcribed as digits: the re-read must still be the one kept.
const YEAR = parseNarration('Before 2017, translation AI had a problem.', { '2017': 'twenty seventeen' });
const year = findRestarts(YEAR.tokens, fake('Before 2017, translation AI had a-- before 2017, translation AI had a problem.'), 20);
ok(year.cuts.length === 1 && year.cuts[0].from === 0 && said(year) === 'before 2017, translation AI had a problem.', 'restart on a pronounced number: the whole first attempt is cut', year.cuts[0]?.said);
// A number written as words but transcribed as digits: the repeated sentence is cut whole, never half of each reading.
const SECS = parseNarration('In the third, only Decider runs. Switching back takes about forty-five seconds.');
const secs = findRestarts(SECS.tokens, fake('In the third, only Decider runs. Switching back takes about 45 seconds. Switching back takes about 45 seconds.'), 20);
ok(secs.cuts.length === 1 && said(secs) === 'In the third, only Decider runs. Switching back takes about 45 seconds.', 'number words vs digits: one whole reading kept', secs.cuts.map((c) => c.said).join(' | '));
const secsAlign = alignTranscript(SECS.tokens, fake('In the third, only Decider runs. Switching back takes about 45 seconds.'), 10);
ok(secsAlign.coverage === 1, 'number words vs digits: every word matched', secsAlign.missing.join(','));
const retimed = findRestarts(LINE.tokens, fake(`Most teems fell. ${clean}`), 20);
ok(monotonic(retimed.transcript) && retimed.transcript[0].start < 0.3 && retimed.durationSec < 20, 'later words move earlier by the amount removed', `first word at ${retimed.transcript[0].start.toFixed(2)}s, ${retimed.durationSec.toFixed(2)}s long`);

// Never cut words the speaker didn't repeat. Both cases come from a real take that lost good audio.
const SEC = parseNarration('On results morning, her page arrives in under a second, and the results computer is never touched.');
const sec = findRestarts(SEC.tokens, fake('On results morning, her pitch arrives in under 1 2nd. And the resource computer is never touched.'), 10);
ok(sec.cuts.length === 0, 'a misheard word ("a second" → "1 2nd", one letter from "and") is not a restart', sec.cuts.map((c) => c.said).join(' | '));
const CLOUDS = parseNarration('On AWS, this uses Lambda, S3 and CloudFront. On Azure, it uses Functions, Blob Storage and Front Door.');
const clouds = findRestarts(CLOUDS.tokens, fake('On AWS this uses a lambda function An S3 bucket and cloud front service. On Azure, it uses Functions, Blob Storage and Front Door.'), 12);
ok(clouds.cuts.length === 0, 'an ad-lib is kept even when the script uses the same word later ("function" … "Functions")', clouds.cuts.map((c) => c.said).join(' | '));

const CDC = parseNarration('July 2026: change alerts. A new order arrives, and Aurora DSQL tells other systems straight away.');
const cdc = findRestarts(CDC.tokens, fake('In July of 2026 change alerts were introduced A new order arrives and Aurora\'s descend A new order arrives and Aurora DSQL tells other systems straight away.'), 14);
ok(cdc.cuts.length === 1 && cdc.cuts[0].said.startsWith('A new order'), 'only the repeated words go; the ad-lib before them stays ("were introduced")', cdc.cuts.map((c) => c.said).join(' | '));
const VMS = parseNarration('Several AI coding tools now use MicroVMs. AWS documented a setup for Claude Managed Agents on June 22, 2026.');
const vms = findRestarts(VMS.tokens, fake('Several AI coding tools now use micro-virtual machines AWS documented the setup for Cloud managed agents on June 2022 AWS documented a setup for Claude managed agents on June 22, 2026.'), 16);
ok(vms.cuts.length === 1 && vms.cuts[0].said.startsWith('AWS') && said(vms).includes('micro-virtual machines'), 'a misheard term stays; the false start after it goes', vms.cuts.map((c) => c.said).join(' | '));
const VM = parseNarration('It checks the signature, then calls RunMicroVM, spinning up a fresh Firecracker VM.');
ok(findRestarts(VM.tokens, fake('It checks the signature then calls run micro virtual machine Spinning up a fresh firecracker virtual machine'), 10).cuts.length === 0, 'a name transcribed as several words is not a restart');

// Stumbles the transcriber never wrote down are found in the audio. Each word is a loud burst (with a dip between
// syllables) at the times the transcript gives, except where a case adds or moves sound on purpose.
const SR = 16000;
const take = (bursts: Array<[number, number]>, seconds: number) => {
  const s = new Int16Array(Math.round(seconds * SR));
  for (const [a, z] of bursts) for (let i = Math.round(a * SR); i < Math.round(z * SR) && i < s.length; i++) s[i] = Math.round(8000 * Math.sin(i * 0.2));
  return { samples: s, rate: SR };
};
const timed = (words: Array<[string, number, number]>): TranscriptWord[] => words.map(([text, start, end]) => ({ text, start, end }));
const WD = parseNarration('The withdrawal is blocked and the balance stays untouched.');
// Recorded: "The re… [pause] withdrawal is blocked…". Transcribed: "The" stretched over the stumble, then "withdrawal".
const wdHeard = timed([['The', 1.0, 1.3], ['withdrawal', 2.2, 2.7], ['is', 2.75, 2.9], ['blocked', 2.95, 3.4], ['and', 3.5, 3.6], ['the', 3.65, 3.75], ['balance', 3.8, 4.3], ['stays', 4.35, 4.7], ['untouched.', 4.75, 5.4]]);
const wdAudio = take([[1.0, 1.16], [1.22, 1.5], ...wdHeard.slice(1).map((w): [number, number] => [w.start - 0.08, w.end])], 6);
const stumble = findRestarts(WD.tokens, wdHeard, 6, wdAudio);
const sc = stumble.cuts[0];
ok(stumble.cuts.length === 1 && sc.from > 1.1 && sc.from < 1.25 && sc.to > 1.9 && sc.to < 2.15 && said(stumble) === WD.spokenText,
  'stumble folded into the word before it: cut from the dip to the next word', sc ? `${sc.from.toFixed(2)}–${sc.to.toFixed(2)}` : 'no cut');
ok(findRestarts(WD.tokens, wdHeard, 6).cuts.length === 0, 'without audio the transcript alone cannot see it (the old behaviour)');
// A word whose ending the transcriber cut short just fades: no new rise, nothing cut.
const fade = take(wdHeard.map((_, i): [number, number] => (i === 0 ? [1.0, 1.45] : [wdHeard[i].start, wdHeard[i].end])), 6);
ok(findRestarts(WD.tokens, wdHeard, 6, fade).cuts.length === 0, 'a word that simply runs past its transcribed end is kept');
// "Real Postgres" heard as "real progress" with a late start: the sound before it is the word's first syllable.
const PG = parseNarration('No servers. Real Postgres.');
const pgHeard = timed([['No', 0.2, 0.4], ['servers', 0.45, 1.0], ['Real', 1.4, 1.8], ['progress.', 2.4, 2.9]]);
const pgAudio = take([[0.2, 0.4], [0.45, 1.0], [1.4, 1.6], [1.64, 1.8], [2.0, 2.2], [2.26, 2.9]], 3.5);
ok(findRestarts(PG.tokens, pgHeard, 3.5, pgAudio).cuts.length === 0, 'a late transcribed start is not a stumble: the next word keeps its first syllable');
// Pauses between sentences are normal, even with a sound in them.
const breath = findRestarts(PG.tokens, pgHeard, 3.5, take([[0.2, 0.4], [0.45, 0.8], [0.86, 1.0], [1.1, 1.2], [1.4, 1.6], [1.64, 1.8], [2.4, 2.9]], 3.5));
ok(breath.cuts.length === 0, 'a sound between sentences is not cut');

// Cutting the audio itself: a 2 s tone with the middle second removed.
const RATE = 44100;
const tone = new Uint8Array(44 + RATE * 4);
const tv = new DataView(tone.buffer);
[...'RIFF'].forEach((c, i) => tv.setUint8(i, c.charCodeAt(0))); tv.setUint32(4, 36 + RATE * 4, true); [...'WAVEfmt '].forEach((c, i) => tv.setUint8(8 + i, c.charCodeAt(0)));
tv.setUint32(16, 16, true); tv.setUint16(20, 1, true); tv.setUint16(22, 1, true); tv.setUint32(24, RATE, true); tv.setUint32(28, RATE * 2, true); tv.setUint16(32, 2, true); tv.setUint16(34, 16, true);
[...'data'].forEach((c, i) => tv.setUint8(36 + i, c.charCodeAt(0))); tv.setUint32(40, RATE * 4, true);
for (let i = 0; i < RATE * 2; i++) tv.setInt16(44 + i * 2, 10000, true);
const cutTone = cutWav(tone, [{ from: 0.5, to: 1.5 }]);
const cv = new DataView(cutTone.buffer);
ok(Math.abs(wavDuration(cutTone)! - 1) < 0.001, 'cut audio is the right length', `${wavDuration(cutTone)!.toFixed(3)}s`);
ok(cv.getInt16(44 + Math.floor(RATE * 0.25) * 2, true) === 10000 && Math.abs(cv.getInt16(44 + Math.floor(RATE * 0.5) * 2, true)) < 300, 'audio is untouched away from the join and fades to near silence at it');
ok(cutWav(tone, []).length === tone.length, 'no cuts: same audio');

const key = process.env.ELEVENLABS_API_KEY;
if (key) {
  const text = "So here's the problem. Your API is getting hammered: one client is firing ten thousand requests a second. How do you slow them down, without blocking everyone else? That's exactly what a token bucket does. Let's build one.";
  const parsed = parseNarration(text);
  const res = await fetch('https://api.elevenlabs.io/v1/text-to-speech/6OzrBCQf8cjERkYgzSg8/with-timestamps?output_format=mp3_44100_128', { method: 'POST', headers: { 'xi-api-key': key, 'Content-Type': 'application/json' }, body: JSON.stringify({ text, model_id: 'eleven_v3' }) });
  const j: any = await res.json();
  const al = j.alignment ?? j.normalized_alignment;
  const truth = alignFromChars(parsed.tokens, al.character_start_times_seconds, al.character_end_times_seconds);
  const f = new FormData();
  f.append('model_id', 'scribe_v2'); f.append('language_code', 'en'); f.append('timestamps_granularity', 'word'); f.append('tag_audio_events', 'false');
  f.append('file', new Blob([Buffer.from(j.audio_base64, 'base64')], { type: 'audio/mpeg' }), 'a.mp3');
  const stt: any = await (await fetch('https://api.elevenlabs.io/v1/speech-to-text', { method: 'POST', headers: { 'xi-api-key': key }, body: f })).json();
  const a = alignTranscript(parsed.tokens, stt.words.filter((w: any) => w.type === 'word'), al.character_end_times_seconds.at(-1));
  const signed = a.words.map((w, i) => w.start - truth[i].start);
  console.log('  signed start error (ms):', signed.map((e) => Math.round(e * 1000)).join(' '));
  console.log('  word durations truth vs scribe (first 8):', a.words.slice(0, 8).map((w, i) => `${parsed.tokens[i].spoken}:${truth[i].start.toFixed(2)}/${w.start.toFixed(2)}`).join(' '));
  const errs = a.words.map((w, i) => Math.abs(w.start - truth[i].start)).sort((x, y) => x - y);
  const p50 = errs[Math.floor(errs.length / 2)], p95 = errs[Math.floor(errs.length * 0.95)], max = errs.at(-1)!;
  console.log(`  real audio: coverage ${a.coverage.toFixed(2)} · median error ${(p50 * 1000).toFixed(0)} ms · p95 ${(p95 * 1000).toFixed(0)} ms · max ${(max * 1000).toFixed(0)} ms · missing: ${a.missing.join(' ')}`);
  ok(p95 < 0.25, 'real speech: 95% of words within 250 ms of exact timings');
}
// A misheard product name must not be cut as a re-read just because "the" matches the next sentence's "The".
const IOT = parseNarration('On AWS, the sensor sends each reading to IoT Core. The Rules Engine checks it and triggers Lambda.');
const misheard = findRestarts(IOT.tokens, fake('On AWS the sensor sends each reading to the Iotic core. The rooms engine checks it and triggers a lambda.'), 10);
ok(misheard.cuts.length === 0, 'misheard term after "the": nothing cut', JSON.stringify(misheard.cuts.map((c) => c.said)));
const realRestart = findRestarts(IOT.tokens, fake('On AWS the sensor sends each reading. On AWS the sensor sends each reading to IoT Core. The Rules Engine checks it and triggers Lambda.'), 12);
ok(realRestart.cuts.length === 1, 'a real re-read is still cut', JSON.stringify(realRestart.cuts.map((c) => c.said)));
// A take that stops before the scene's last words needs a retake; a misheard last word does not.
const KENYA = parseNarration('After 7 months, time in range rose to 90.9%, and time too cold fell to 1.5%.');
ok(missingEnding(KENYA.tokens, fake('After 7 months time in range rule')) !== null, 'cut-off ending detected', String(missingEnding(KENYA.tokens, fake('After 7 months time in range rule'))));
ok(missingEnding(KENYA.tokens, fake('After 7 months time in range rose to 90.9% and time too cold fell to 1.5% sir')) === null, 'complete take: no missing ending');
ok(missingEnding(IOT.tokens, fake('On AWS the sensor sends each reading to the Iotic core. The rooms engine checks it and triggers a lander.')) === null, 'one misheard last word is not a cut-off');
// Real recordings from ex-mxlogvjo-us9u: Transcribe spelling drift across restarts ("valid"→"value", "lock"→"log", "Hajkop"→"Hashikop"→"Hashikov").
const RC = parseNarration('The fix is short-lived OIDC identity. Each CI job requests a fresh token valid for only a few minutes, scoped to exactly one role.', { OIDC: 'open ID connect' });
const rc = findRestarts(RC.tokens, fake('The fix is short-lived open ID connect identity Each CI job requests a fresh token valid for only Each CI job requests a fresh token value for only a few minutes scope to exactly one rule'), 20);
ok(rc.cuts.length === 1 && rc.cuts[0].said === 'Each CI job requests a fresh token valid for only' && said(rc) === 'The fix is short-lived open ID connect identity Each CI job requests a fresh token value for only a few minutes scope to exactly one rule', 're-read with misheard word in second take: first attempt cut whole', rc.cuts.map((c) => c.said).join(' | '));
const HCP = parseNarration('State files hold cloud keys. HashiCorp found no evidence any published release was modified.');
const hcp = findRestarts(HCP.tokens, fake('State files hold cloud keys Hajkop found Hashikop found no evidence any published release was modified Hashikop found no evidence any published release was for Hashikov found no evidence Hashikov found no evidence any published release was modified'), 30);
ok(hcp.cuts.length === 1 && said(hcp) === 'State files hold cloud keys Hashikov found no evidence any published release was modified', '4 chained restarts with variably-transcribed proper noun collapse into one cut', hcp.cuts.map((c) => c.said).join(' | '));
const MIT = parseNarration('This stops a poisoned version from silently landing. The lock file pins the exact hash.');
const mit = findRestarts(MIT.tokens, fake('This stops a poisoned version from silently landing The lock file pins the The log file pins the exact hash'), 18);
ok(mit.cuts.length === 1 && mit.cuts[0].said === 'The lock file pins the' && said(mit) === 'This stops a poisoned version from silently landing The log file pins the exact hash', 'short phrase re-read cuts whole first attempt (no mid-phrase splice)', mit.cuts.map((c) => c.said).join(' | '));
// Parallel contrasting clauses ("a red team, which is the offensive team, and a blue team, which is the defensive team")
// share function words + one repeated noun ("team") and must NEVER be mistaken for a false-start re-read.
const PURPLE = parseNarration('A Purple Team lifecycle is a continuous, collaborative loop where Red Team (offense) and Blue Team (defense) work together openly instead of running isolated, one-off penetration tests and "throwing a PDF report over the wall."');
const purple = findRestarts(PURPLE.tokens, fake('A purple team life cycle is a continuous collaborative loop where a red team, which is the offensive team, and a blue team, which is the defensive team, work together openly instead of running isolated one-off penetration tests and just submitting a PDF report.'), 16);
ok(purple.cuts.length === 0, 'parallel contrasting clauses (red/offensive vs blue/defensive): nothing cut', JSON.stringify(purple.cuts.map((c) => c.said)));

console.log(fails ? `\n✖ ${fails} failed` : '\n✔ alignment checks passed');
process.exit(fails ? 1 : 0);
