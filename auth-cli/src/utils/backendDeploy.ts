import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { spawnSync } from 'child_process';
import chalk from 'chalk';
import { logger } from './logger';
import { readYaml } from './fileUtils';
import { cfnTemplateToAuthConfig, isCfnTemplate } from './cfnParser';

// The auth API (backend-code/auth) is copied into the CLI package at build time by
// scripts/bundle-backend.js. Same relative path from src/utils (ts-node) and dist/utils.
export const BUNDLED_BACKEND_DIR = path.resolve(__dirname, '..', '..', 'backend');

export const BACKEND_DIR_NAME = 'backend';

export interface BackendDeployOptions {
  /** Name of the already-deployed Cognito stack whose outputs wire up the API. */
  cognitoStackName: string;
  /** Folder holding the Cognito template; the backend is scaffolded into <dir>/backend. */
  resourceDir: string;
  /** The Cognito template, when known — only used to sanity-check its auth flows. */
  templatePath?: string;
  environment?: string;
  region?: string;
  profile?: string;
  /** Existing artifact bucket, for identities that may not create SAM's managed one. */
  s3Bucket?: string;
  /** Policy ARN set as the permissions boundary of the API's IAM roles. */
  permissionsBoundary?: string;
}

export interface CognitoOutputs {
  userPoolId: string;
  userPoolArn: string;
  clientId: string;
  clientSecret: string;
}

interface StackOutput {
  OutputKey: string;
  OutputValue: string;
}

function samArgs(base: string[], options: { region?: string; profile?: string }): string[] {
  const args = [...base];
  if (options.region) args.push('--region', options.region);
  if (options.profile) args.push('--profile', options.profile);
  return args;
}

// `--no-resolve-s3` is explicit because a samconfig.toml may turn resolve_s3 on (older copies of
// the backend's do), and sam rejects it combined with a named bucket.
export function s3Args(bucket?: string): string[] {
  return bucket ? ['--no-resolve-s3', '--s3-bucket', bucket] : ['--resolve-s3'];
}

export function fetchStackOutputs(
  stackName: string,
  options: { region?: string; profile?: string },
): StackOutput[] {
  const result = spawnSync(
    'sam',
    samArgs(['list', 'stack-outputs', '--stack-name', stackName, '--output', 'json'], options),
    { encoding: 'utf8' },
  );

  if (result.error || result.status !== 0) {
    throw new Error(
      `Could not read outputs of stack "${stackName}": ${(result.stderr || result.error?.message || '').trim()}`,
    );
  }

  return JSON.parse(result.stdout) as StackOutput[];
}

// A single-client template names its outputs after the backend's own parameters
// (CognitoUserPoolClientId / CognitoClientSecret, see cfnGenerator.ts). With several clients
// they're AppClient<Name>Id / AppClient<Name>Secret, and the first one is used.
export function resolveCognitoOutputs(outputs: StackOutput[]): CognitoOutputs {
  const byKey = new Map(outputs.map((o) => [o.OutputKey, o.OutputValue]));

  // cfnGenerator.ts emits the Cognito-prefixed names; the bare ones are accepted as a fallback.
  const userPoolId = byKey.get('CognitoUserPoolId') ?? byKey.get('UserPoolId');
  const userPoolArn = byKey.get('CognitoUserPoolArn') ?? byKey.get('UserPoolArn');
  if (!userPoolId || !userPoolArn) {
    throw new Error('Cognito stack has no CognitoUserPoolId / CognitoUserPoolArn outputs.');
  }

  let clientId = byKey.get('CognitoUserPoolClientId');
  let clientSecret = byKey.get('CognitoClientSecret') ?? '';

  if (!clientId) {
    const clientKey = outputs.map((o) => o.OutputKey).find((k) => /^AppClient.+Id$/.test(k));
    if (!clientKey) throw new Error('Cognito stack has no app client id output.');

    clientId = byKey.get(clientKey) as string;
    clientSecret = byKey.get(clientKey.replace(/Id$/, 'Secret')) ?? '';
    logger.warn(
      `Several app clients found; wiring the API to ${clientKey.replace(/^AppClient|Id$/g, '')}.`,
    );
  }

  return { userPoolId, userPoolArn, clientId, clientSecret };
}

// The backend's ProjectName prefixes every Lambda, role and log group, and is constrained to
// ^[a-z][a-z0-9-]{1,28}[a-z0-9]$.
export function toProjectName(stackName: string): string {
  let name = stackName
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[^a-z]+/, '');
  name = name.slice(0, 30).replace(/-+$/, '');
  if (name.length < 3) name = `auth-${name || 'app'}`.slice(0, 30).replace(/-+$/, '');
  return name;
}

export function parseEnvFile(content: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const line of content.split(/\r?\n/)) {
    const match = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/.exec(line);
    if (!match) continue;
    env[match[1]] = match[2].replace(/^(['"])(.*)\1$/, '$2');
  }
  return env;
}

function serializeEnv(env: Record<string, string>): string {
  const header = [
    '# Written by `auth deploy-backend`. Cognito values are refreshed from the Cognito stack',
    '# on every run; everything else (RESET_TOKEN_SECRET included) is kept as you leave it.',
    '# Redeploy just the API with: npm run deploy:env',
    '#',
    '# Holds secrets — keep it out of git.',
    '',
  ];
  return `${header.join('\n')}${Object.entries(env)
    .map(([k, v]) => `${k}=${v}`)
    .join('\n')}\n`;
}

// Copies the bundled backend into the project without overwriting anything already there,
// so local edits to handlers survive a redeploy.
export function scaffoldBackend(targetDir: string): void {
  if (!fs.existsSync(BUNDLED_BACKEND_DIR)) {
    throw new Error(
      `Bundled backend not found at ${BUNDLED_BACKEND_DIR}. Rebuild auth-cli with \`npm run build\`.`,
    );
  }

  let written = 0;
  const copy = (from: string, to: string): void => {
    if (fs.statSync(from).isDirectory()) {
      fs.mkdirSync(to, { recursive: true });
      for (const entry of fs.readdirSync(from)) copy(path.join(from, entry), path.join(to, entry));
    } else if (!fs.existsSync(to)) {
      fs.copyFileSync(from, to);
      written++;
    }
  };
  copy(BUNDLED_BACKEND_DIR, targetDir);

  const gitignore = path.join(targetDir, '.gitignore');
  if (!fs.existsSync(gitignore)) {
    fs.writeFileSync(gitignore, '.env\n.aws-sam/\nnode_modules/\n', 'utf8');
  }

  const deployScript = path.join(targetDir, 'scripts', 'deploy.sh');
  if (fs.existsSync(deployScript)) fs.chmodSync(deployScript, 0o755);

  if (written > 0)
    logger.info(`Backend code written to ${chalk.bold(targetDir)} (${written} files).`);
  else logger.info(`Using existing backend code in ${chalk.bold(targetDir)}.`);
}

// API Gateway's CloudWatch Logs role is per account+region and only one stack may own it.
// Claim it only when nothing has set it yet; the answer is then persisted in .env, so a later
// redeploy of this same stack doesn't see "already set" and delete the role it owns.
function apiGatewayLogsRoleIsUnset(options: { region?: string; profile?: string }): boolean {
  const args = ['apigateway', 'get-account', '--query', 'cloudwatchRoleArn', '--output', 'text'];
  if (options.region) args.push('--region', options.region);
  if (options.profile) args.push('--profile', options.profile);
  const result = spawnSync('aws', args, { encoding: 'utf8' });
  if (result.error || result.status !== 0) return false;
  const value = result.stdout.trim();
  return value === '' || value === 'None';
}

function warnIfAdminAuthMissing(templatePath?: string): void {
  if (!templatePath) return;
  try {
    const doc = readYaml(templatePath);
    if (!isCfnTemplate(doc)) return;
    const client = cfnTemplateToAuthConfig(doc).appClients?.[0];
    if (client && !client.authFlows?.includes('ALLOW_ADMIN_USER_PASSWORD_AUTH')) {
      logger.warn(
        `App client "${client.name}" does not allow ADMIN_USER_PASSWORD_AUTH — the API's /auth/signin will fail until it does. Add it with \`auth add-client\` or edit the template and redeploy.`,
      );
    }
  } catch {
    // Only a heads-up; never block the deploy on it.
  }
}

function run(args: string[], cwd: string): void {
  logger.info(`Running: sam ${args.join(' ')}\n`);
  const result = spawnSync('sam', args, { cwd, stdio: 'inherit' });
  if (result.error) throw new Error(`Failed to run sam CLI: ${result.error.message}`);
  if (result.status !== 0) throw new Error(`sam ${args[0]} failed (exit ${result.status}).`);
}

// Deploys the auth API stack wired to an existing Cognito stack. Returns the API base URL.
export async function deployBackend(options: BackendDeployOptions): Promise<string | undefined> {
  const { cognitoStackName, resourceDir, profile } = options;

  logger.title('Deploying auth API (Lambda + API Gateway)');

  const cognito = resolveCognitoOutputs(
    fetchStackOutputs(cognitoStackName, { region: options.region, profile }),
  );
  const region = options.region ?? cognito.userPoolArn.split(':')[3];

  warnIfAdminAuthMissing(options.templatePath);

  const backendDir = path.join(resourceDir, BACKEND_DIR_NAME);
  scaffoldBackend(backendDir);

  const envPath = path.join(backendDir, '.env');
  const existing = fs.existsSync(envPath) ? parseEnvFile(fs.readFileSync(envPath, 'utf8')) : {};

  const env: Record<string, string> = {
    StackName: `${cognitoStackName}-api`,
    ProjectName: toProjectName(cognitoStackName),
    ApiStageName: 'v1',
    ResetTokenTtlSeconds: '600',
    CorsAllowOrigin: '*',
    LogRetentionInDays: '30',
    LogLevel: 'info',
    ThrottlingRateLimit: '50',
    ThrottlingBurstLimit: '100',
    ...existing,
    // Always taken from this run / the Cognito stack, so the API can't point at a stale pool.
    Environment: options.environment ?? existing.Environment ?? 'dev',
    AWS_REGION: region,
    CognitoUserPoolId: cognito.userPoolId,
    CognitoUserPoolArn: cognito.userPoolArn,
    CognitoUserPoolClientId: cognito.clientId,
    CognitoClientSecret: cognito.clientSecret,
  };

  // DeploymentBucket is the name the backend's deploy.sh reads; 1.1.1-1.1.3 wrote S3Bucket.
  const bucket = options.s3Bucket || existing.DeploymentBucket || existing.S3Bucket;
  if (bucket) env.DeploymentBucket = bucket;
  if (options.permissionsBoundary) env.PermissionsBoundaryArn = options.permissionsBoundary;

  // No default on purpose: it signs password-reset tokens, so each deployment gets its own.
  if (!env.RESET_TOKEN_SECRET) env.RESET_TOKEN_SECRET = crypto.randomBytes(48).toString('base64');

  if (env.ManageApiGatewayAccount === undefined) {
    env.ManageApiGatewayAccount = apiGatewayLogsRoleIsUnset({ region, profile }) ? 'true' : 'false';
  }

  fs.writeFileSync(envPath, serializeEnv(env), { encoding: 'utf8', mode: 0o600 });
  logger.info(`Settings saved to ${chalk.bold(envPath)}`);

  const parameterOverrides = [
    `ProjectName=${env.ProjectName}`,
    `Environment=${env.Environment}`,
    `ApiStageName=${env.ApiStageName}`,
    `CognitoUserPoolId=${env.CognitoUserPoolId}`,
    `CognitoUserPoolArn=${env.CognitoUserPoolArn}`,
    `CognitoUserPoolClientId=${env.CognitoUserPoolClientId}`,
    `CognitoClientSecret=${env.CognitoClientSecret}`,
    `ResetTokenSecret=${env.RESET_TOKEN_SECRET}`,
    `ResetTokenTtlSeconds=${env.ResetTokenTtlSeconds}`,
    `CorsAllowOrigin=${env.CorsAllowOrigin}`,
    `LogRetentionInDays=${env.LogRetentionInDays}`,
    `LogLevel=${env.LogLevel}`,
    `ThrottlingRateLimit=${env.ThrottlingRateLimit}`,
    `ThrottlingBurstLimit=${env.ThrottlingBurstLimit}`,
    `ManageApiGatewayAccount=${env.ManageApiGatewayAccount}`,
  ];

  // Only when set, so a backend scaffolded before the parameter existed still deploys.
  if (env.PermissionsBoundaryArn) {
    parameterOverrides.push(`PermissionsBoundaryArn=${env.PermissionsBoundaryArn}`);
  }

  run(['build', '-t', 'template.yaml', '--cached', '--parallel'], backendDir);

  // The overrides carry secrets, so they're left out of the logged command line.
  const deployArgs = samArgs(
    [
      'deploy',
      '--stack-name',
      env.StackName,
      '--s3-prefix',
      env.StackName,
      '--capabilities',
      'CAPABILITY_NAMED_IAM',
      ...s3Args(env.DeploymentBucket),
      '--no-confirm-changeset',
      '--no-fail-on-empty-changeset',
    ],
    { region, profile },
  );
  logger.info(`Running: sam ${deployArgs.join(' ')} --parameter-overrides …\n`);
  const result = spawnSync('sam', [...deployArgs, '--parameter-overrides', ...parameterOverrides], {
    cwd: backendDir,
    stdio: 'inherit',
  });
  if (result.error) throw new Error(`Failed to run sam CLI: ${result.error.message}`);
  if (result.status !== 0) throw new Error(`sam deploy failed (exit ${result.status}).`);

  const apiUrl = fetchStackOutputs(env.StackName, { region, profile }).find(
    (o) => o.OutputKey === 'ApiInvokeUrl',
  )?.OutputValue;

  logger.divider();
  logger.success(`Auth API stack "${env.StackName}" deployed.`);
  if (apiUrl)
    logger.info(`Point the frontend at it with: ${chalk.bold(`VITE_API_BASE_URL=${apiUrl}`)}`);
  logger.divider();

  return apiUrl;
}
