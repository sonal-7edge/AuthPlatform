# auth

Reusable AWS Lambda functions for common backend auth flows — Sign Up, Sign In (password + OTP,
by email or phone number), Logout and Token Refresh — backed by Amazon Cognito. Framework/IaC-agnostic: every handler
is a plain `exports.handler = async (event) => {...}`, so you wire it into API Gateway /
Cognito Lambda triggers with whatever tooling you already use (Serverless Framework, SAM,
CDK, Terraform...).

```
auth/
  lib/       # Cognito SDK wrapper, JWT verification, response helpers
  handlers/  # one Lambda per API endpoint
```

## Implemented in this pass

| Endpoint | Handler | Request body | Response |
|---|---|---|---|
| `/auth/signup` | `handlers/sign_up.js` | `{firstName,lastName,email\|phone,password}` | `{message}` |
| `/auth/signin` | `handlers/sign_in.js` | `{email\|phone,password}` | `{message,challenge,session,channel,destination,codeLength,attemptsRemaining}` |
| `/auth/verify-otp` (sign-in) | `handlers/verify_otp.js` | `{otp,session}` | `{idToken,refreshToken,user}` |
| `/auth/verify-otp` (sign-up) | `handlers/verify_otp.js` | `{identifier,otp}` | `{message}` |
| `/auth/logout` | `handlers/logout.js` | `Authorization: Bearer <idToken>` | `{message}` |
| `/auth/refresh` | `handlers/refresh_token.js` | `{refreshToken}` | `{idToken,refreshToken}` |
| `/auth/resend-otp` | `handlers/resend-otp.js` | `{identifier}` | `{message}` |
| `/auth/forgot-password` | `handlers/forgot_password.js` | `{email\|phone}` | `{message}` |
| `/auth/verify-reset-otp` | `handlers/verify_reset_otp.js` | `{identifier,otp}` | `{resetToken}` |
| `/auth/reset-password` | `handlers/reset_password.js` | `{resetToken,newPassword}` | `{message}` |
| `/auth/change-password` | `handlers/change_password.js` | `Authorization: Bearer <idToken>`, `{currentPassword,newPassword}` | `{message}` |
| `/auth/delete-account` | `handlers/delete_account.js` | `Authorization: Bearer <idToken>`, `{password}` | `{message}` |
| `/auth/tokens` | `handlers/tokens.js` | `Authorization: Bearer <idToken>`, optional `{refreshToken}` | `{idToken,refreshToken?,user}` |

Every route above is routed to the handler named in the table — there are no 501 stubs left.

Plus three **Cognito triggers** (not HTTP routes) that drive sign-in:

| Trigger | Handler |
|---|---|
| DefineAuthChallenge | `handlers/define_auth_challenge.js` |
| CreateAuthChallenge | `handlers/create_auth_challenge.js` |
| VerifyAuthChallengeResponse | `handlers/verify_auth_challenge_response.js` |

⚠️ **`auth-client` needs a matching change.** `signin` now returns an OTP challenge, not tokens,
and the client must send the returned `session` back to `verify-otp` with the code. On a wrong
code `verify-otp` answers 400 with a **new** `session` — the old one is spent.

## How sign-in works — password + OTP (Cognito `CUSTOM_AUTH`)

Phone-number login and email login are the same flow; the identifier decides where the code goes.

```
POST /auth/signin {phone|email, password}
  AdminInitiateAuth(CUSTOM_AUTH, USERNAME=<alias>)
    define  -> CUSTOM_CHALLENGE           (PASSWORD round)
    create  -> {step: PASSWORD}
  AdminRespondToAuthChallenge(ANSWER=<password>, ClientMetadata={channel: sms|email})
    verify  -> AdminInitiateAuth(ADMIN_USER_PASSWORD_AUTH) checks the password
    define  -> wrong: fail (401)  |  right: CUSTOM_CHALLENGE (OTP round)
    create  -> generate code, send by SNS (sms) or SES (email), keep only its hash
  <- 200 {challenge: "OTP", session, channel, destination: "+1******4567", attemptsRemaining}

POST /auth/verify-otp {otp, session}
  AdminRespondToAuthChallenge(ANSWER=<otp>)
    verify  -> hash matches and not expired?
    define  -> right: issue tokens  |  wrong & attempts left: retry  |  else: fail
  <- 200 {idToken, refreshToken, user}
  <- 400 {message, session: <new>, attemptsRemaining}       wrong code, try again
  <- 401                                                    attempts used up / code expired
```

Design points, against the reference (Zoodpay `Admin_Web`) and this repo's earlier attempt:

- **The password round is a `CUSTOM_CHALLENGE`**, not SRP → `PASSWORD_VERIFIER` as in the
  reference. This service authenticates server-side, so there is no client SRP exchange; the
  verify trigger checks the password with `ADMIN_USER_PASSWORD_AUTH`, which keeps the pool's
  lockout and disabled-user rules in force. `sign_in.js` answers that round inside the same
  request, so the client never sees it.
- **The `session` travels with the client** — an opaque base64url blob holding Cognito's Session
  and the user's real Cognito username (`lib/sign_in_session.js`). The earlier attempt kept it in an
  in-memory `Map`, so `/auth/verify-otp` (a different Lambda) never found it. Nothing is stored
  server-side now.
- **Retries reuse the same code** until it expires, as in the reference — a wrong guess does not
  send another SMS. Signing in again sends a fresh one. After `OTP_MAX_ATTEMPTS` wrong codes, or
  once `OTP_TTL_SECONDS` passes, `define` ends the chain and the user signs in again.
- **Only the code's SHA-256 hash is kept** (in `privateChallengeParameters` / `challengeMetadata`),
  compared in constant time. The reference stored the plaintext code.
- **No bypass code.** The reference accepted a fixed `999999` when `DEBUG=true`.
- **Codes go only to verified destinations.** A user who signed in by phone is texted; by email,
  emailed. If that attribute isn't verified, the other verified one is used; if neither is,
  sign-in fails with 500 *"Could not send the verification code"*.

Why the service sends the code itself: Cognito's built-in sender only delivers messages Cognito
composes (sign-up and reset codes). A custom challenge is ours, so `create_auth_challenge.js`
delivers it through `lib/notifier.js` — SNS for SMS, SES for email.

## How sign-up verification works

Cognito owns the sign-up code end to end — this service never generates, stores or sends it.

1. `POST /auth/signup` calls `SignUp` and stops there, leaving the user **UNCONFIRMED**, which makes
   Cognito send its own verification code.
2. `POST /auth/verify-otp {identifier, otp}` (no `session`) calls `ConfirmSignUp`, moving the user
   to **CONFIRMED**. It returns `{message}` and no tokens; the client then signs in.

## Required Cognito configuration (provisioning is a separate concern — see CNE-442)

This package assumes a User Pool + App Client already exist with:

- Explicit auth flows: **`ALLOW_CUSTOM_AUTH`** (sign-in), `ALLOW_ADMIN_USER_PASSWORD_AUTH`
  (password check in the verify trigger, change-password, delete-account) and
  `ALLOW_REFRESH_TOKEN_AUTH`. A missing flow fails with
  `InvalidParameterException: Auth flow not enabled for this client`.
- **Lambda triggers** set to this stack's outputs: `DefineAuthChallenge` →
  `DefineAuthChallengeFunctionArn`, `CreateAuthChallenge` → `CreateAuthChallengeFunctionArn`,
  `VerifyAuthChallengeResponse` → `VerifyAuthChallengeFunctionArn`. The pool lives outside this
  stack, so set these in the pool's own template (`LambdaConfig`). Avoid
  `aws cognito-idp update-user-pool --lambda-config ...` on its own: that call resets every
  setting you don't pass.
- `email` and/or `phone_number` under `AutoVerifiedAttributes` and as alias attributes, so users
  can sign in with either and the attribute is verified at sign-up.
- Optional: the app client's `AuthSessionValidity` (default 3 minutes) bounds how long a user has
  to type the code. Raise it if `OtpTtlSeconds` is longer.

Delivery prerequisites:

- **SMS:** the account must be out of the SNS SMS sandbox to text unverified numbers, with a
  spend limit high enough for your volume. Some countries also require a registered sender id.
- **Email:** `OtpFromEmail` must be a verified SES identity, and SES must be out of its sandbox to
  email unverified recipients. Leave `OtpFromEmail` empty to disable email codes.

IAM is in `template.yaml`: the API functions share one role (Cognito admin calls only), and the
three triggers get a separate role with `cognito-idp:AdminInitiateAuth`, `sns:Publish`, and
`ses:SendEmail` restricted to `OtpFromEmail`.

## Environment variables

See `.env.example`: `AWS_REGION`, `COGNITO_USER_POOL_ID`, `COGNITO_CLIENT_ID`,
`COGNITO_CLIENT_SECRET` (optional), `RESET_TOKEN_SECRET` (required — signs the forgot-password
`resetToken`), `RESET_TOKEN_TTL_SECONDS`, and for sign-in OTPs `OTP_TTL_SECONDS` (default 300),
`OTP_MAX_ATTEMPTS` (default 3), `OTP_FROM_EMAIL` and `SMS_SENDER_ID` (optional).

Deployed, these come from `template.yaml` parameters. **`ResetTokenSecret` has no default and no
empty fallback on purpose** — `lib/reset_token.js` passes it straight to `crypto.createHmac`, which
throws `TypeError: The "key" argument must be of type string` on an unset value, and a shared
default would let anyone forge a token that resets any account. Generate one with
`openssl rand -base64 48` and pass it at deploy time:

```bash
sam deploy --parameter-overrides ResetTokenSecret="$(openssl rand -base64 48)"
```

## Known limitation — `/auth/refresh` and app clients with a secret

`POST /auth/refresh` only receives `{refreshToken}` — no username — so it can't compute
Cognito's `SECRET_HASH` (which is keyed by username). This works as-is when the app client has
**no** client secret configured (the common choice for a browser-facing SPA client). If your
app client does have a secret, extend the request to also carry the identifier and pass it
through to `Cognito.refreshTokens(refreshToken, username)`.

## `/auth/tokens` — how it identifies the caller

`auth-client`'s `fetchTokens()` calls this, and adopting the tokens it returns is what flips
`isAuthenticated` — which is what swaps a host app from `<AuthFlow />` to its home screen. The
generated `SignIn` screen calls it straight after `signIn`, so a 501 here left a user with
correct credentials stuck on the sign-in form.

**Identity comes from the Bearer idToken, never from the request body.** That distinction is why
this handler used to be a deliberate 501: the older contract sent `{email}` and nothing else, and
an email is not proof of anything — honouring it would have minted tokens for any account whose
address you could guess.

`auth-client` 0.2.0 closed that gap. Its HTTP backend sends an **empty body** (the identifier it
resolves locally is passed only to the mock backend), and its request interceptor attaches the
stored idToken to every call except `/auth/refresh` — see `dist` → `httpClient.js`. So the request
now arrives with a Cognito-signed token to verify, and the route carries the `CognitoAuthorizer`
on top of the handler's own `verifyIdToken`, the same belt-and-braces as `/auth/logout`.

Two paths, both requiring a valid idToken first:

- **`{refreshToken}` in the body** — mints a genuinely fresh pair off Cognito. The verified claims
  supply the username here, so `SECRET_HASH` is computable and this works on an app client that
  has a client secret — unlike `/auth/refresh` (see the limitation below).
- **empty body** (what the client sends today) — returns the verified idToken with the profile
  decoded from its claims. Nothing new is issued: with no password and no refresh token there is
  nothing to mint from, and echoing a token the caller just presented and we verified grants no
  access it didn't already have.

`refreshToken` is left out of the response on that second path on purpose — the client's
`saveTokens()` merges into the stored set, so omitting the key preserves the refresh token
sign-in saved rather than clobbering it.

## Forgot-password design note

Cognito's native `ConfirmForgotPassword` needs the new password at the same time as the code,
but the `auth-client` contract splits "verify code" and "set new password" into two separate
calls (`verify-reset-otp` then `reset-password`). Bridged by calling `ConfirmForgotPassword`
with a throwaway random password inside `verify_reset_otp.js` (spends the code, proves it was
correct), returning a signed short-lived `resetToken` (`lib/reset_token.js`, HMAC-SHA256 over
`RESET_TOKEN_SECRET`), then `reset_password.js` uses `AdminSetUserPassword` with the real new
password when called with that token.

`change_password.js` and `delete_account.js` re-verify the caller's current password via
`AdminInitiateAuth(ADMIN_USER_PASSWORD_AUTH)` — the same check round 1 of sign-in uses — since
the client only ever holds an idToken, never an accessToken, so Cognito's own
`ChangePassword`/`DeleteUser` APIs (which take an access token) aren't usable here; both use the
admin (`AdminSetUserPassword` / `AdminDeleteUser`) equivalents instead.

`resend-otp.js` maps straight onto Cognito's `ResendConfirmationCode`, so it only applies to an
account still UNCONFIRMED. Cognito invalidates the previous code when it sends the new one.

## Running locally

From `backend-code/`, not from here:

```bash
cd backend-code
npm install
npm test    # jest — handlers take their Cognito/verifier collaborators as an
            # injectable second argument, so no AWS account is needed
npm run lint
```

There is no live Cognito User Pool in this environment, so these tests are the extent of
verification possible here. End-to-end verification against a real pool and the running
`auth-client` / `frontend-code` is a manual follow-up (CNE-442).

## Deploying with SAM

`template.yaml` is a single hand-edited SAM template: one Lambda + CloudWatch log group per
route, an API Gateway REST API in front of them, and one shared IAM role.

Dependencies and every command live at `backend-code/` — `auth/` holds only source, docs and the
template. `CodeUri` in the template is `../` for that reason, which is also why each `Handler` is
`auth/handlers/<name>.handler`.

```bash
cd backend-code
npm install
npm run deploy
```

That's it, on any machine, including a fresh clone. `samconfig.toml` is **committed**, so the stack
name, region and Cognito parameters are already filled in — nothing to configure. The command
validates the template, builds, shows you the resource diff, and waits for `y` before touching AWS.

What you need first: the SAM CLI, and AWS credentials for the target account.

### Changing the settings

```bash
npm run deploy:guided
```

Re-prompts for everything and rewrites `samconfig.toml`. Two things to check in the diff before
committing what it wrote:

- it saves `capabilities = "CAPABILITY_IAM"`, but this template needs `CAPABILITY_NAMED_IAM` because
  the execution role has an explicit name. The npm scripts pass the right one on the command line, so
  deploys still work — but fix the file anyway so it isn't misleading.
- **never let `CognitoClientSecret` end up in there.** It is a real secret and that file is in git. If
  the app client has one, pass it per-deploy instead:
  `npm run build && sam deploy --parameter-overrides "$(existing overrides)" CognitoClientSecret=...`

Note the guided prompt for `CognitoClientSecret` is a hidden `getpass` field — a paste doesn't echo,
which looks like it failed. Press Enter to skip it; most app clients have no secret.

### Restricted accounts (no bucket creation, mandatory permissions boundary)

Some accounts give you a role that cannot create S3 buckets and can only create IAM roles that
carry a specific permissions boundary. Two `.env` settings cover that:

```bash
DeploymentBucket=okr-sam-artifacts-575228958582            # existing bucket, replaces --resolve-s3
PermissionsBoundaryArn=arn:aws:iam::575228958582:policy/OKR-boundary
```

`scripts/deploy.sh` then passes `--s3-bucket` instead of `--resolve-s3` (sam rejects both together,
so don't set `resolve_s3` in `samconfig.toml`), and every IAM role in `template.yaml` gets the
boundary. Don't use `sam deploy --guided` on such an account: it tries to create sam's own bucket.

### Deploying a second stack

`samconfig.toml` points at one account, one pool, one stack. For a second environment, override just
what differs and give it its own config env:

```bash
npm run build
sam deploy --config-env staging --stack-name authplatform-staging-auth --save-params \
  --capabilities CAPABILITY_NAMED_IAM --resolve-s3 \
  --parameter-overrides Environment=staging \
    CognitoUserPoolId=<pool> CognitoUserPoolArn=<arn> CognitoUserPoolClientId=<client> \
    ManageApiGatewayAccount=false
```

`ManageApiGatewayAccount=false` for any stack after the first in a given account and region — only one
can own that account-wide API Gateway logging role.

Or drive SAM directly and pass everything explicitly:

```bash
sam deploy \
  --stack-name authplatform-dev-auth \
  --region ap-south-1 \
  --capabilities CAPABILITY_NAMED_IAM \
  --resolve-s3 \
  --no-fail-on-empty-changeset \
  --parameter-overrides \
    Environment=dev \
    CognitoUserPoolId=ap-south-1_AbCdEf123 \
    CognitoUserPoolArn=arn:aws:cognito-idp:ap-south-1:111122223333:userpool/ap-south-1_AbCdEf123 \
    CognitoUserPoolClientId=1h57kf5cpq17m0eml12EXAMPLE
```

Either way, redeploys after the first are just `npm run deploy`.

One thing to check on a **brand-new AWS account**: add `ManageApiGatewayAccount=true` to the
parameter overrides so the stack creates API Gateway's account-wide CloudWatch Logs role. Without it
the stage's access logging fails at create time. See
[docs/api-infrastructure.md](docs/api-infrastructure.md#5-deploying).

After the first deploy, attach the three challenge triggers to the user pool (see
[Required Cognito configuration](#required-cognito-configuration-provisioning-is-a-separate-concern--see-cne-442))
— until then `/auth/signin` fails, because `CUSTOM_AUTH` has no triggers to run.

### Testing it

```bash
sam local start-api --port 3000

curl -s localhost:3000/auth/signup -H 'Content-Type: application/json' \
  -d '{"firstName":"Ada","lastName":"Lovelace","email":"ada@example.com","password":"Str0ng-Passw0rd!"}'

# one function, no API Gateway — event on stdin
sam local generate-event apigateway aws-proxy --method POST --path auth/signin \
    --body '{"email":"ada@example.com","password":"Str0ng-Passw0rd!"}' \
  | sam local invoke SigninFunction --event -

# logs from the deployed stack
sam logs --stack-name authplatform-dev-auth --name SignupFunction --tail
```

`sam local` needs the same environment variables the stack sets. Pass them with
`--env-vars`, or export them into a file first — see the docs.

### Adding an endpoint

Copy two blocks in `template.yaml` and change five values. Full walkthrough:
[docs/api-infrastructure.md §3](docs/api-infrastructure.md#3-adding-an-endpoint).

Each handler is independent — the only state carried between requests is the sign-in `session`,
which the client holds — so nothing here depends on two Lambdas sharing memory.
