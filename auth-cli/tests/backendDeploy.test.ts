import { parseEnvFile, resolveCognitoOutputs, toProjectName } from '../src/utils/backendDeploy';

const PROJECT_NAME = /^[a-z][a-z0-9-]{1,28}[a-z0-9]$/;

describe('toProjectName', () => {
  it.each([
    ['my-app', 'my-app'],
    ['My_App.Prod', 'my-app-prod'],
    ['123service', 'service'],
    ['x', 'auth-x'],
    ['a-very-long-stack-name-that-goes-past-thirty-chars', 'a-very-long-stack-name-that-go'],
    ['trailing----', 'trailing'],
  ])('%s -> %s', (input, expected) => {
    const name = toProjectName(input);
    expect(name).toBe(expected);
    expect(name).toMatch(PROJECT_NAME);
  });
});

describe('resolveCognitoOutputs', () => {
  const pool = [
    { OutputKey: 'UserPoolId', OutputValue: 'us-east-1_abc' },
    {
      OutputKey: 'UserPoolArn',
      OutputValue: 'arn:aws:cognito-idp:us-east-1:123:userpool/us-east-1_abc',
    },
  ];

  it('uses the single-client output names', () => {
    expect(
      resolveCognitoOutputs([
        ...pool,
        { OutputKey: 'CognitoUserPoolClientId', OutputValue: 'client1' },
        { OutputKey: 'CognitoClientSecret', OutputValue: 's3cret' },
      ]),
    ).toEqual({
      userPoolId: 'us-east-1_abc',
      userPoolArn: 'arn:aws:cognito-idp:us-east-1:123:userpool/us-east-1_abc',
      clientId: 'client1',
      clientSecret: 's3cret',
    });
  });

  it('falls back to the first AppClient<Name>Id and its matching secret', () => {
    const out = resolveCognitoOutputs([
      ...pool,
      { OutputKey: 'AppClientwebId', OutputValue: 'web' },
      { OutputKey: 'AppClientwebSecret', OutputValue: 'websecret' },
      { OutputKey: 'AppClientmobileId', OutputValue: 'mobile' },
    ]);
    expect(out.clientId).toBe('web');
    expect(out.clientSecret).toBe('websecret');
  });

  it('allows a client without a secret', () => {
    const out = resolveCognitoOutputs([
      ...pool,
      { OutputKey: 'CognitoUserPoolClientId', OutputValue: 'public' },
    ]);
    expect(out.clientSecret).toBe('');
  });

  it('reads the pool output names the generated template uses', () => {
    const out = resolveCognitoOutputs([
      { OutputKey: 'CognitoUserPoolId', OutputValue: 'us-east-1_gen' },
      { OutputKey: 'CognitoUserPoolArn', OutputValue: 'arn:generated' },
      { OutputKey: 'CognitoUserPoolClientId', OutputValue: 'client1' },
    ]);
    expect(out.userPoolId).toBe('us-east-1_gen');
    expect(out.userPoolArn).toBe('arn:generated');
  });

  it('rejects a stack that is not a user pool', () => {
    expect(() => resolveCognitoOutputs([])).toThrow(/UserPoolId/);
  });
});

describe('parseEnvFile', () => {
  it('reads KEY=VALUE lines, ignores comments, strips quotes, keeps = in values', () => {
    expect(
      parseEnvFile('# comment\nA=1\nB="two"\n\nRESET_TOKEN_SECRET=ab+/cd==\nCorsAllowOrigin=*\n'),
    ).toEqual({ A: '1', B: 'two', RESET_TOKEN_SECRET: 'ab+/cd==', CorsAllowOrigin: '*' });
  });
});
