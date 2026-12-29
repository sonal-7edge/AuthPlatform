import fs from 'fs';
import path from 'path';
import yaml from 'js-yaml';
import { AuthConfig } from '../types';

// Every CloudFormation intrinsic cfnGenerator.ts emits, parsed into its long form so a generated
// template can be read back in.
const CFN_TAGS: Array<{ tag: string; kind: 'scalar' | 'sequence'; key: string }> = [
  { tag: '!Ref', kind: 'scalar', key: 'Ref' },
  { tag: '!Sub', kind: 'scalar', key: 'Fn::Sub' },
  { tag: '!GetAtt', kind: 'scalar', key: 'Fn::GetAtt' },
  { tag: '!If', kind: 'sequence', key: 'Fn::If' },
  { tag: '!Not', kind: 'sequence', key: 'Fn::Not' },
  { tag: '!Equals', kind: 'sequence', key: 'Fn::Equals' },
];

const CFN_SCHEMA = yaml.DEFAULT_SCHEMA.extend(
  CFN_TAGS.map(
    ({ tag, kind, key }) =>
      new yaml.Type(tag, {
        kind,
        construct: (data: unknown): Record<string, unknown> => ({ [key]: data }),
      }),
  ),
);

export const DEFAULT_RESOURCE_DIR = 'resources/auth';

export function resolveOutputPath(filename: string, dir?: string): string {
  return path.resolve(dir ?? process.cwd(), filename);
}

// Used when the user doesn't pass an explicit --output directory: writes land in
// resources/auth (created on first use) instead of scattering into the cwd.
export function resolveDefaultOutputDir(): string {
  const dir = path.resolve(process.cwd(), DEFAULT_RESOURCE_DIR);
  ensureDirExists(dir);
  return dir;
}

export function ensureDirExists(dir: string): void {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

export function fileExists(filePath: string): boolean {
  return fs.existsSync(filePath);
}

export function writeYaml(filePath: string, data: AuthConfig): void {
  ensureDirExists(path.dirname(filePath));
  const content = yaml.dump(data, {
    indent: 2,
    lineWidth: 120,
    quotingType: '"',
    forceQuotes: false,
  });
  fs.writeFileSync(filePath, content, 'utf8');
}

export function readYaml(filePath: string): unknown {
  if (!fileExists(filePath)) {
    throw new Error(`File not found: ${filePath}`);
  }
  const content = fs.readFileSync(filePath, 'utf8');
  // CFN-aware so this can read back either a plain auth-config.yaml or a
  // generated cognito-template.yaml (which uses !Sub/!Ref/!If/... tags).
  return yaml.load(content, { schema: CFN_SCHEMA });
}
