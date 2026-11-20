#!/usr/bin/env node
/**
 * Puts a static Linux ARM64 ffmpeg (from the ffmpeg-static npm package) in build-temp/ffmpeg-layer/bin/ffmpeg, where the
 * CDK stack packs it into a Lambda layer for the pipeline (noise removal on recorded takes). Run automatically by the
 * deploy when the binary is missing; safe to re-run. build-temp/ is git-ignored: the 50 MB binary is never committed.
 */
import { execSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const out = join(root, 'build-temp', 'ffmpeg-layer', 'bin', 'ffmpeg');
if (existsSync(out)) process.exit(0);

const work = join(root, 'build-temp', 'ffmpeg-fetch');
mkdirSync(work, { recursive: true });
writeFileSync(join(work, 'package.json'), JSON.stringify({ name: 'ffmpeg-fetch', private: true }));
// ffmpeg-static's install step downloads the binary for the platform npm reports, so ask for the Lambda's.
execSync('npm install ffmpeg-static@5.3.0 --no-audit --no-fund --no-save', {
  cwd: work, stdio: 'inherit', env: { ...process.env, npm_config_platform: 'linux', npm_config_arch: 'arm64' },
});
mkdirSync(dirname(out), { recursive: true });
copyFileSync(join(work, 'node_modules', 'ffmpeg-static', 'ffmpeg'), out);
copyFileSync(join(work, 'node_modules', 'ffmpeg-static', 'ffmpeg.LICENSE'), join(dirname(out), 'ffmpeg.LICENSE'));
chmodSync(out, 0o755);
console.log(`ffmpeg for Lambda (linux arm64) → ${out}`);
