import fs from 'fs';
import path from 'path';
import chalk from 'chalk';
import inquirer from 'inquirer';
import { Command } from 'commander';
import { runAuthPrompts } from '../prompts/authPrompts';
import { filterYesNo, transformYesNo, validateYesNo } from '../prompts/yesNoQuestion';
import { ConfigService } from '../services/configService';
import { ConfigValidator } from '../validators/configValidator';
import { generateCfnTemplate } from '../utils/cfnGenerator';
import { cfnTemplateToAuthConfig, isCfnTemplate } from '../utils/cfnParser';
import { logger } from '../utils/logger';
import { requireAwsIdentity } from '../utils/awsIdentity';
import {
  declaresPermissionsBoundary,
  DeployOptions,
  hasAwsCredentialsInEnv,
  runDeploy,
} from './deployCommand';
import {
  CFN_OUTPUT_FILE,
  DEPLOY_ENVIRONMENT_CHOICES,
  DEPLOY_ENVIRONMENTS,
  DeployEnvironment,
} from '../config/constants';
import {
  DEFAULT_RESOURCE_DIR,
  ensureDirExists,
  fileExists,
  readYaml,
  resolveDefaultOutputDir,
  resolveOutputPath,
} from '../utils/fileUtils';
import { AuthConfig } from '../types';

export function loadConfigFromFile(file: string): {
  config: AuthConfig;
  filePath: string;
  fromTemplate: boolean;
} {
  const filePath = path.isAbsolute(file) ? file : resolveOutputPath(file);

  if (!fileExists(filePath)) {
    logger.error(`File not found: ${filePath}`);
    process.exit(1);
  }

  logger.info(`Reading: ${filePath}`);

  const raw = readYaml(filePath);

  if (isCfnTemplate(raw)) {
    return { config: cfnTemplateToAuthConfig(raw), filePath, fromTemplate: true };
  }

  const validator = new ConfigValidator();
  const result = validator.validate(raw);

  if (!result.valid) {
    logger.error('Cannot generate template — auth-config.yaml has validation errors:');
    result.errors.forEach((e) => logger.list([e]));
    process.exit(1);
  }

  return { config: raw as AuthConfig, filePath, fromTemplate: false };
}

export function runGenerate(file: string, output: string): void {
  const { config } = loadConfigFromFile(file);
  const outputPath = path.isAbsolute(output) ? output : resolveOutputPath(output);
  writeCfnOutput(config, outputPath);
}

export function writeCfnOutput(config: AuthConfig, outputPath: string): void {
  const template = generateCfnTemplate(config);

  ensureDirExists(path.dirname(outputPath));
  fs.writeFileSync(outputPath, template, 'utf8');

  logger.divider();
  logger.success(`CloudFormation template written to: ${chalk.bold(outputPath)}`);
  logger.divider();
  logger.info(
    `Deploy with: ${chalk.gray(`sam deploy --template-file ${path.basename(outputPath)} --stack-name ${config.stackName ?? config.poolName} --capabilities CAPABILITY_IAM --resolve-s3`)}`,
  );
}

interface GenerateOptions extends Pick<DeployOptions, 's3Bucket' | 'permissionsBoundary'> {
  output?: string;
}

export function registerGenerateCommand(program: Command): void {
  program
    .command('generate')
    .description('Generate a CloudFormation template by answering the setup wizard')
    .option(
      '-o, --output <file>',
      `Output path for the CloudFormation template (default: ${DEFAULT_RESOURCE_DIR}/${CFN_OUTPUT_FILE})`,
    )
    .option(
      '--s3-bucket <name>',
      'Existing S3 bucket for deploy artifacts (default: SAM creates its own)',
      process.env.AUTH_CLI_S3_BUCKET,
    )
    .option(
      '--permissions-boundary <arn>',
      'Permissions boundary for the IAM roles these stacks create',
      process.env.AUTH_CLI_PERMISSIONS_BOUNDARY,
    )
    .action(async (options: GenerateOptions) => {
      await requireAwsIdentity();

      const outputPath =
        options.output ?? resolveOutputPath(CFN_OUTPUT_FILE, resolveDefaultOutputDir());

      logger.title('AWS Cognito Auth Configuration Wizard');
      logger.info('Answer the following questions to generate your CloudFormation template\n');

      const answers = await runAuthPrompts();

      const validator = new ConfigValidator();
      const service = new ConfigService(validator);

      const config: AuthConfig = service.buildConfig(answers);
      const result = service.validateConfig(config);

      if (!result.valid) {
        logger.error('Cannot generate template — configuration has validation errors:');
        result.errors.forEach((e) => logger.list([e]));
        process.exit(1);
      }

      writeCfnOutput(config, outputPath);

      await promptDeploy(outputPath, config.poolName, config.region, options);
    });
}

export const validateBoundaryArn = (value: string): true | string =>
  value === '' || /^arn:aws[a-zA-Z-]*:iam::(\d{12}|aws):policy\/.+$/.test(value)
    ? true
    : 'Enter a policy ARN like arn:aws:iam::123456789012:policy/name, or leave it empty';

async function promptDeploy(
  templatePath: string,
  defaultStackName: string,
  defaultRegion: string,
  options: GenerateOptions,
): Promise<void> {
  const { shouldDeploy } = await inquirer.prompt<{ shouldDeploy: boolean }>([
    {
      type: 'input',
      name: 'shouldDeploy',
      message: 'Deploy this stack now with `sam deploy`? (y/n)',
      filter: filterYesNo,
      validate: validateYesNo,
      transformer: transformYesNo,
    },
  ]);

  if (!shouldDeploy) return;

  if (!hasAwsCredentialsInEnv()) {
    logger.warn('No AWS credentials detected in this shell. Export them first, e.g.:');
    logger.list([
      'export AWS_ACCESS_KEY_ID=...',
      'export AWS_SECRET_ACCESS_KEY=...',
      'export AWS_SESSION_TOKEN=...   # only if using temporary/SSO credentials',
    ]);
  }

  const { stackName, environment, withBackend } = await inquirer.prompt<{
    stackName: string;
    environment: DeployEnvironment;
    withBackend: boolean;
  }>([
    {
      type: 'input',
      name: 'stackName',
      message: 'Stack name:',
      default: defaultStackName,
    },
    {
      type: 'list',
      name: 'environment',
      message: "Deploy stage (sets the template's Environment parameter):",
      choices: DEPLOY_ENVIRONMENT_CHOICES,
      default: DEPLOY_ENVIRONMENTS[0],
    },
    {
      type: 'input',
      name: 'withBackend',
      message: 'Also deploy the auth API (Lambda + API Gateway) wired to this user pool? (y/n)',
      filter: filterYesNo,
      validate: validateYesNo,
      transformer: transformYesNo,
    },
  ]);

  // Only asked when neither the flag nor its env var supplied a value.
  const restricted = await inquirer.prompt<{ s3Bucket?: string; permissionsBoundary?: string }>([
    {
      type: 'input',
      name: 's3Bucket',
      message: 'Existing S3 bucket for deploy files (press Enter to let SAM create one):',
      when: !options.s3Bucket,
      filter: (value: string): string => value.trim(),
    },
    {
      type: 'input',
      name: 'permissionsBoundary',
      message: 'IAM permissions boundary ARN (press Enter if your account does not need one):',
      when:
        (withBackend || declaresPermissionsBoundary(templatePath)) && !options.permissionsBoundary,
      filter: (value: string): string => value.trim(),
      validate: validateBoundaryArn,
    },
  ]);

  await runDeploy(templatePath, {
    stackName,
    region: defaultRegion,
    environment,
    withBackend,
    s3Bucket: options.s3Bucket || restricted.s3Bucket,
    permissionsBoundary: options.permissionsBoundary || restricted.permissionsBoundary,
  });
}
