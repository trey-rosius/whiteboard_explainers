import * as cdk from 'aws-cdk-lib';
import {
  aws_cognito as cognito,
  aws_iam as iam,
  aws_lambda as lambda,
  aws_s3 as s3,
  aws_ssm as ssm,
} from 'aws-cdk-lib';
import { NodejsFunction, OutputFormat } from 'aws-cdk-lib/aws-lambda-nodejs';
import { Hosting, BlocksStack, BlocksPresets } from '@aws-blocks/blocks/cdk';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { cpSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { getStackName } from '@aws-blocks/blocks/scripts';

const __dirname = dirname(fileURLToPath(import.meta.url));

const app = new cdk.App();

const sandboxMode = app.node.tryGetContext('sandboxMode') === 'true';
const projectRoot = app.node.tryGetContext('projectRoot') || process.cwd();

const stackName = getStackName({ sandbox: sandboxMode, projectRoot });
export const blocksStack = await BlocksStack.create(app, stackName, {
  backendHandlerPath: join(__dirname, 'index.handler.ts'),
  backendCDKPath: join(__dirname, 'index.ts'),
  defaults: sandboxMode ? BlocksPresets.sandbox : BlocksPresets.production,
});

// ─── Explainer video pipeline (durable Lambda → Remotion Lambda) ───────────────
// Everything renders in the cloud. The Blocks API starts jobs (api: `explainer` namespace);
// names are deterministic so the backend finds them from BLOCKS_STACK_NAME with no extra config.
if (!sandboxMode) {
  const explainerRoot = join(__dirname, '..', 'explainer');
  const account = cdk.Stack.of(blocksStack).account;

  const bucket = new s3.Bucket(blocksStack, 'ExplainerBucket', {
    bucketName: `${stackName}-explainer`,
    blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
    enforceSSL: true,
    encryption: s3.BucketEncryption.S3_MANAGED,
    removalPolicy: cdk.RemovalPolicy.RETAIN,
    lifecycleRules: [{ prefix: 'explainer/tts-cache/', expiration: cdk.Duration.days(90) }],
    // Browser uploads of narration takes (presigned, 15-minute, single-object PUTs).
    cors: [
      { allowedMethods: [s3.HttpMethods.PUT], allowedOrigins: ['*'], allowedHeaders: ['content-type'], maxAge: 3600 },
      // The posting kit loads the finished video into the page so the phone's share sheet can hand it to TikTok, Instagram or YouTube.
      { allowedMethods: [s3.HttpMethods.GET], allowedOrigins: ['https://studio.educloud.academy', 'http://localhost:5173'], maxAge: 3600 },
    ],
  });

  // Icon packs are read from disk at runtime → ship the needed files as a layer (built at synth time).
  const layerDir = join(__dirname, '..', 'out', 'explainer-layer');
  const nm = join(layerDir, 'nodejs', 'node_modules');
  rmSync(layerDir, { recursive: true, force: true });
  const copy = (pkg: string, entries: string[]) =>
    entries.forEach((e) => cpSync(join(__dirname, '..', 'node_modules', pkg, e), join(nm, pkg, e), { recursive: true }));
  copy('lucide-static', ['package.json', 'icons']);
  copy('aws-icons', ['package.json', 'icons']);
  copy('simple-icons', ['package.json', 'index.js', 'index.mjs']);
  const iconLayer = new lambda.LayerVersion(blocksStack, 'ExplainerIconLayer', {
    code: lambda.Code.fromAsset(layerDir),
    compatibleRuntimes: [lambda.Runtime.NODEJS_22_X],
    description: 'Icon packs for the explainer video pipeline',
  });

  // ffmpeg (static Linux ARM64 build) for cleaning up recorded takes. Fetched into git-ignored build-temp/ on first deploy.
  execFileSync(process.execPath, [join(__dirname, '..', 'scripts', 'fetch-ffmpeg.mjs')], { stdio: 'inherit' });
  const ffmpegLayer = new lambda.LayerVersion(blocksStack, 'ExplainerFfmpegLayer', {
    code: lambda.Code.fromAsset(join(__dirname, '..', 'build-temp', 'ffmpeg-layer')),
    compatibleRuntimes: [lambda.Runtime.NODEJS_22_X],
    compatibleArchitectures: [lambda.Architecture.ARM_64],
    description: 'Static ffmpeg 7 (GPLv3, from ffmpeg-static) for noise removal on recorded narration',
  });

  const pipelineFn = new NodejsFunction(blocksStack, 'ExplainerPipeline', {
    functionName: `${stackName}-explainer`,
    entry: join(explainerRoot, 'pipeline', 'durable-handler.ts'),
    handler: 'handler',
    runtime: lambda.Runtime.NODEJS_22_X,
    architecture: lambda.Architecture.ARM_64,
    // Story mode transcodes phone clips (4K HEVC → 1080p H.264) in this function: more CPU, and /tmp room for the original plus the proxy.
    memorySize: 2048,
    ephemeralStorageSize: cdk.Size.mebibytes(2048),
    timeout: cdk.Duration.minutes(15),
    // A durable execution stays pinned to the version it started on, possibly for days while waiting for a recording.
    // Deleting that version on deploy hangs the stack and strands the video, so versions are kept.
    currentVersionOptions: { removalPolicy: cdk.RemovalPolicy.RETAIN },
    durableConfig: { executionTimeout: cdk.Duration.days(14), retentionPeriod: cdk.Duration.days(14) },
    layers: [iconLayer, ffmpegLayer],
    projectRoot: join(__dirname, '..'),
    depsLockFilePath: join(__dirname, '..', 'package-lock.json'),
    environment: {
      EXPLAINER_BUCKET: bucket.bucketName,
      BEDROCK_MODEL_ID: 'us.anthropic.claude-opus-4-6-v1',
      RESEARCH_JUDGE_MODEL: 'us.anthropic.claude-sonnet-4-6',
      EXPLAINER_SSM_PREFIX: '/video-explainer/',
      QA_VISION: 'true',
      BLOCKS_API_URL: blocksStack.apiUrl,
      PROGRESS_TOKEN_SECRET: 'video-explainer/progress-token',
      NODE_OPTIONS: '--enable-source-maps',
      FFMPEG_PATH: '/opt/bin/ffmpeg',
    },
    bundling: {
      format: OutputFormat.ESM,
      target: 'node22',
      mainFields: ['module', 'main'],
      externalModules: ['lucide-static', 'aws-icons', 'simple-icons'],
      loader: { '.md': 'text' },
      banner: "import{createRequire as __bannerCreateRequire}from'module';const require=__bannerCreateRequire(import.meta.url);",
      sourceMap: true,
    },
  });
  const pipelineAlias = new lambda.Alias(blocksStack, 'ExplainerPipelineProd', { aliasName: 'prod', version: pipelineFn.currentVersion });

  bucket.grantReadWrite(pipelineFn);
  pipelineFn.addToRolePolicy(new iam.PolicyStatement({ actions: ['bedrock:InvokeModel', 'bedrock:InvokeModelWithResponseStream', 'bedrock:InvokeTool'], resources: ['*'] }));
  pipelineFn.addToRolePolicy(new iam.PolicyStatement({
    actions: ['ssm:GetParameters', 'ssm:GetParameter'],
    resources: [`arn:aws:ssm:${cdk.Stack.of(blocksStack).region}:${account}:parameter/video-explainer/*`],
  }));
  // Remotion Lambda client permissions (render, stills, progress)
  pipelineFn.addToRolePolicy(new iam.PolicyStatement({ actions: ['lambda:InvokeFunction', 'lambda:GetFunction'], resources: [`arn:aws:lambda:*:${account}:function:remotion-render-*`] }));
  pipelineFn.addToRolePolicy(new iam.PolicyStatement({
    actions: ['s3:GetObject', 's3:PutObject', 's3:ListBucket', 's3:GetBucketLocation', 's3:DeleteObject'],
    resources: ['arn:aws:s3:::remotionlambda-*', 'arn:aws:s3:::remotionlambda-*/*'],
  }));
  pipelineFn.addToRolePolicy(new iam.PolicyStatement({ actions: ['s3:ListAllMyBuckets'], resources: ['*'] }));
  // Word timings for recorded takes (finds re-read sentences). Transcribe reads the take and writes its result with these
  // same credentials, which the bucket grant above already covers.
  pipelineFn.addToRolePolicy(new iam.PolicyStatement({
    actions: ['transcribe:StartTranscriptionJob', 'transcribe:GetTranscriptionJob'],
    resources: [`arn:aws:transcribe:${blocksStack.region}:${account}:transcription-job/*`],
  }));
  pipelineFn.addToRolePolicy(new iam.PolicyStatement({
    actions: ['secretsmanager:GetSecretValue'],
    resources: [`arn:aws:secretsmanager:${cdk.Stack.of(blocksStack).region}:${account}:secret:video-explainer/progress-token-*`],
  }));

  // Proof shots: a small x86_64 function with headless Chrome that photographs the pages a video quotes.
  const captureFn = new NodejsFunction(blocksStack, 'ExplainerCapture', {
    functionName: `${stackName}-capture`,
    entry: join(explainerRoot, 'pipeline', 'capture-handler.ts'),
    handler: 'handler',
    runtime: lambda.Runtime.NODEJS_22_X,
    architecture: lambda.Architecture.X86_64,
    memorySize: 2048,
    timeout: cdk.Duration.seconds(90),
    projectRoot: join(__dirname, '..'),
    depsLockFilePath: join(__dirname, '..', 'package-lock.json'),
    environment: { EXPLAINER_BUCKET: bucket.bucketName, NODE_OPTIONS: '--enable-source-maps' },
    bundling: {
      format: OutputFormat.ESM,
      target: 'node22',
      mainFields: ['module', 'main'],
      // Chrome ships as a compressed binary inside the package; it must be installed, not bundled.
      nodeModules: ['@sparticuz/chromium'],
      banner: "import{createRequire as __bannerCreateRequire}from'module';const require=__bannerCreateRequire(import.meta.url);",
      sourceMap: true,
    },
  });
  bucket.grantPut(captureFn, 'explainer/*');
  captureFn.grantInvoke(pipelineFn);
  pipelineFn.addEnvironment('CAPTURE_FUNCTION', captureFn.functionName);

  // Role assumed by Remotion's render functions (name is fixed by Remotion), plus write access to our bucket.
  const remotionRole = new iam.Role(blocksStack, 'RemotionLambdaRole', {
    roleName: 'remotion-lambda-role',
    assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
  });
  remotionRole.addToPolicy(new iam.PolicyStatement({ actions: ['s3:ListAllMyBuckets'], resources: ['*'] }));
  remotionRole.addToPolicy(new iam.PolicyStatement({
    actions: ['s3:CreateBucket', 's3:ListBucket', 's3:PutBucketAcl', 's3:GetObject', 's3:DeleteObject', 's3:PutObjectAcl', 's3:PutObject', 's3:GetBucketLocation'],
    resources: ['arn:aws:s3:::remotionlambda-*', 'arn:aws:s3:::remotionlambda-*/*'],
  }));
  remotionRole.addToPolicy(new iam.PolicyStatement({ actions: ['lambda:InvokeFunction'], resources: ['arn:aws:lambda:*:*:function:remotion-render-*'] }));
  remotionRole.addToPolicy(new iam.PolicyStatement({ actions: ['logs:CreateLogGroup'], resources: ['arn:aws:logs:*:*:log-group:/aws/lambda-insights'] }));
  remotionRole.addToPolicy(new iam.PolicyStatement({
    actions: ['logs:CreateLogStream', 'logs:PutLogEvents'],
    resources: ['arn:aws:logs:*:*:log-group:/aws/lambda/remotion-render-*', 'arn:aws:logs:*:*:log-group:/aws/lambda-insights:*'],
  }));
  bucket.grantReadWrite(remotionRole);

  // Blocks backend: start executions + read status/video
  blocksStack.executionRole.addToPrincipalPolicy(new iam.PolicyStatement({
    actions: ['lambda:InvokeFunction'],
    // Name-based ARN (not a resource reference): the pipeline's env references the API URL, so a direct
    // reference here would create a CloudFormation dependency cycle.
    resources: [`arn:aws:lambda:${cdk.Stack.of(blocksStack).region}:${account}:function:${stackName}-explainer`, `arn:aws:lambda:${cdk.Stack.of(blocksStack).region}:${account}:function:${stackName}-explainer:*`],
  }));
  // Cancel + self-healing sweep: look up and stop durable executions of the pipeline (and nothing else).
  blocksStack.executionRole.addToPrincipalPolicy(new iam.PolicyStatement({
    actions: ['lambda:ListDurableExecutionsByFunction', 'lambda:GetDurableExecution', 'lambda:StopDurableExecution', 'lambda:SendDurableExecutionCallbackSuccess'],
    resources: [
      `arn:aws:lambda:${cdk.Stack.of(blocksStack).region}:${account}:function:${stackName}-explainer`,
      `arn:aws:lambda:${cdk.Stack.of(blocksStack).region}:${account}:function:${stackName}-explainer:*`,
    ],
  }));
  blocksStack.executionRole.addToPrincipalPolicy(new iam.PolicyStatement({
    actions: ['ssm:GetParameters', 'ssm:GetParameter'],
    resources: ['voices', 'elevenlabs-voice-id', 'ai-voice', 'max-concurrent', 'daily-limit', 'owner-email', 'free-video-limit', 'paid-emails', 'remotion-function-name', 'remotion-serve-url', 'render-max-lambdas'].map((n) => `arn:aws:ssm:${cdk.Stack.of(blocksStack).region}:${account}:parameter/video-explainer/${n}`),
  }));
  blocksStack.executionRole.addToPrincipalPolicy(new iam.PolicyStatement({
    actions: ['s3:GetObject', 's3:ListBucket'],
    resources: [bucket.bucketArn, bucket.arnForObjects('explainer/*')],
  }));
  // Deleting a video removes its folder. The shared caches (explainer/tts-cache/) are never targeted by the code.
  blocksStack.executionRole.addToPrincipalPolicy(new iam.PolicyStatement({
    actions: ['s3:DeleteObject'],
    resources: [bucket.arnForObjects('explainer/*')],
  }));
  // Short-lived presigned uploads of the user's narration takes, story photos, clips and music, and proof-style
  // screenshots (each person's own prefix), and nothing else.
  blocksStack.executionRole.addToPrincipalPolicy(new iam.PolicyStatement({
    actions: ['s3:PutObject'],
    resources: [bucket.arnForObjects('explainer/*/narration/*'), bucket.arnForObjects('explainer/assets/*'), bucket.arnForObjects('explainer/proof-uploads/*')],
  }));
  // "Tell the story": speech-to-text on a voice note the owner uploaded. Transcribe reads the note and writes its result
  // with these same credentials: the GetObject (explainer/*) and PutObject (explainer/assets/*) grants above cover both.
  blocksStack.executionRole.addToPrincipalPolicy(new iam.PolicyStatement({
    actions: ['transcribe:StartTranscriptionJob', 'transcribe:GetTranscriptionJob'],
    resources: [`arn:aws:transcribe:${cdk.Stack.of(blocksStack).region}:${account}:transcription-job/story-tell-*`],
  }));
  // Posting kit: writes a description and hashtags from the final script for videos that have none, and saves them.
  blocksStack.executionRole.addToPrincipalPolicy(new iam.PolicyStatement({
    actions: ['bedrock:InvokeModel'],
    resources: [`arn:aws:bedrock:*:${account}:inference-profile/us.anthropic.claude-sonnet-4-6*`, 'arn:aws:bedrock:*::foundation-model/anthropic.claude-sonnet-4-6*'],
  }));
  blocksStack.executionRole.addToPrincipalPolicy(new iam.PolicyStatement({
    actions: ['s3:PutObject'],
    resources: [bucket.arnForObjects('explainer/*/metadata.json')],
  }));
  // Script editor & Node Studio: saves edited scripts, graph.json, node artifacts, and runs Remotion Lambda renders.
  blocksStack.executionRole.addToPrincipalPolicy(new iam.PolicyStatement({
    actions: ['s3:PutObject'],
    resources: [
      bucket.arnForObjects('explainer/*/spec.*'),
      bucket.arnForObjects('explainer/*/narration-request.json'),
      bucket.arnForObjects('explainer/*/graph.json'),
      bucket.arnForObjects('explainer/*/nodes/*'),
      bucket.arnForObjects('explainer/brand-kits/*'),
    ],
  }));
  blocksStack.executionRole.addToPrincipalPolicy(new iam.PolicyStatement({
    actions: ['lambda:InvokeFunction'],
    resources: [`arn:aws:lambda:${cdk.Stack.of(blocksStack).region}:${account}:function:remotion-render-*`],
  }));
  blocksStack.executionRole.addToPrincipalPolicy(new iam.PolicyStatement({
    actions: ['s3:GetObject', 's3:PutObject', 's3:ListBucket', 's3:GetBucketLocation', 's3:DeleteObject'],
    resources: ['arn:aws:s3:::remotionlambda-*', 'arn:aws:s3:::remotionlambda-*/*'],
  }));
  blocksStack.executionRole.addToPrincipalPolicy(new iam.PolicyStatement({ actions: ['s3:ListAllMyBuckets'], resources: ['*'] }));

  // Sign-in (the AuthCognito block has no option for these yet). Email codes need SES, and SES needs a sending
  // authorization policy on the identity for email.cognito-idp.amazonaws.com. Open sign-up is off: this is the only account.
  const userPool = blocksStack.node.findAll().find((c): c is cognito.CfnUserPool =>
    cdk.CfnResource.isCfnResource(c) && c.cfnResourceType === 'AWS::Cognito::UserPool');
  if (!userPool) throw new Error('Sign-in user pool not found');
  userPool.addPropertyOverride('EmailConfiguration', {
    EmailSendingAccount: 'DEVELOPER',
    From: 'Durable Studio <support@educloud.academy>',
    SourceArn: `arn:aws:ses:${cdk.Stack.of(blocksStack).region}:${account}:identity/support@educloud.academy`,
  });
  // The studio's sign-in account. Kept in .env (STUDIO_OWNER_EMAIL) so it isn't in the repo; deploying without it would delete the account.
  const ownerEmail = process.env.STUDIO_OWNER_EMAIL;
  if (!ownerEmail) throw new Error('Set STUDIO_OWNER_EMAIL in .env before deploying');
  new cognito.CfnUserPoolUser(blocksStack, 'StudioOwner', {
    userPoolId: userPool.ref,
    username: ownerEmail,
    messageAction: 'SUPPRESS',
    userAttributes: [{ name: 'email', value: ownerEmail }, { name: 'email_verified', value: 'true' }],
  });
  // The API reads this to know who owns the videos made before the studio had several people.
  new ssm.StringParameter(blocksStack, 'StudioOwnerEmail', { parameterName: '/video-explainer/owner-email', stringValue: ownerEmail.trim().toLowerCase() });
  // Other people (STUDIO_MEMBER_EMAILS in .env, comma-separated). Each has a private library and calendar.
  // The id comes from the email, so adding or removing one person never touches the others' accounts.
  const members = [...new Set((process.env.STUDIO_MEMBER_EMAILS ?? '').split(',').map((e) => e.trim().toLowerCase()).filter(Boolean))]
    .filter((e) => e !== ownerEmail.trim().toLowerCase());
  for (const email of members) {
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error(`STUDIO_MEMBER_EMAILS: "${email}" is not an email address`);
    new cognito.CfnUserPoolUser(blocksStack, `StudioMember${createHash('sha256').update(email).digest('hex').slice(0, 10)}`, {
      userPoolId: userPool.ref,
      username: email,
      messageAction: 'SUPPRESS',
      userAttributes: [{ name: 'email', value: email }, { name: 'email_verified', value: 'true' }],
    });
  }

  new cdk.CfnOutput(blocksStack, 'ExplainerBucketName', { value: bucket.bucketName });
  new cdk.CfnOutput(blocksStack, 'ExplainerPipelineAlias', { value: pipelineAlias.functionArn });
}

// Add static site hosting when deploying
if (!sandboxMode) {
  new Hosting(blocksStack, 'Hosting', {
    root: join(__dirname, '..'),
    buildCommand: 'npm run build',
    buildOutputDir: 'dist',
    api: blocksStack,
    domain: { domainName: 'studio.educloud.academy', hostedZone: 'educloud.academy', hostedZoneId: 'Z08369192HQK5TJ7EQDJJ' },
  });
}
