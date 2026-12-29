import { validateBoundaryArn } from '../src/commands/generateCommand';
import { s3Args } from '../src/utils/backendDeploy';
import { DEFAULT_AUTH_FLOWS } from '../src/config/constants';

describe('restricted-account deploy settings', () => {
  it('accepts an empty boundary or a policy ARN, and rejects anything else', () => {
    expect(validateBoundaryArn('')).toBe(true);
    expect(validateBoundaryArn('arn:aws:iam::123456789012:policy/my-boundary')).toBe(true);
    expect(validateBoundaryArn('my-boundary')).toEqual(expect.any(String));
  });

  it('uses the named bucket, or lets SAM resolve one', () => {
    expect(s3Args('my-bucket')).toEqual(['--no-resolve-s3', '--s3-bucket', 'my-bucket']);
    expect(s3Args('')).toEqual(['--resolve-s3']);
  });

  it('preselects the auth flow the auth API signs in with', () => {
    expect(DEFAULT_AUTH_FLOWS).toContain('ALLOW_ADMIN_USER_PASSWORD_AUTH');
  });
});
