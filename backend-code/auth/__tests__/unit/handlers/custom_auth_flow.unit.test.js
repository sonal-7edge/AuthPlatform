/**
 * End-to-end validation of password + OTP sign-in, without AWS.
 *
 * FakeCognito plays Cognito's part of the CUSTOM_AUTH loop: on every
 * InitiateAuth / RespondToAuthChallenge it runs the REAL trigger handlers
 * (define -> create, then verify -> define -> create) in the order Cognito
 * does, keeps the round history in event.request.session, and issues
 * single-use Session strings. The API handlers on top are the real ones too,
 * so this covers the whole contract the client sees.
 */
const crypto = require('crypto')
const define = require('../../../handlers/define_auth_challenge')
const create = require('../../../handlers/create_auth_challenge')
const verify = require('../../../handlers/verify_auth_challenge_response')
const signIn = require('../../../handlers/sign_in')
const verifyOtp = require('../../../handlers/verify_otp')
const { OTP_MAX_ATTEMPTS, OTP_TTL_SECONDS } = require('../../../lib/otp')

const cognitoError = (name, message) => Object.assign(new Error(message), { name })

const encodeJwt = (claims) => {
    const part = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url')
    return `${part({ alg: 'none' })}.${part(claims)}.sig`
}

class FakeCognito {
    constructor(users, notifier) {
        this.users = users
        this.notifier = notifier
        this.sessions = new Map()
    }

    findByAlias(alias) {
        return this.users.find((user) => user.attributes.email === alias || user.attributes.phone_number === alias)
    }

    async adminVerifyPassword({ username, password }) {
        const user = this.users.find((candidate) => candidate.username === username)
        if (!user || user.password !== password) {
            throw cognitoError('NotAuthorizedException', 'Incorrect username or password.')
        }
    }

    async runDefine(state, user_not_found = false) {
        const event = { request: { session: state.history, userNotFound: user_not_found }, response: {} }
        return (await define.handler(event)).response
    }

    async runCreate(state, client_metadata) {
        const event = {
            request: {
                challengeName: 'CUSTOM_CHALLENGE',
                session: state.history,
                userAttributes: state.user.attributes,
                clientMetadata: client_metadata,
            },
            response: {},
        }
        const { response } = await create.handler(event, { notifier: this.notifier })
        state.current = response
        const token = crypto.randomUUID()
        this.sessions.set(token, state)
        return {
            ChallengeName: 'CUSTOM_CHALLENGE',
            Session: token,
            ChallengeParameters: { ...response.publicChallengeParameters, USERNAME: state.user.username },
        }
    }

    async initiateCustomAuth(alias) {
        const user = this.findByAlias(alias)
        const state = { user, history: [] }
        const decision = await this.runDefine(state, !user)
        if (decision.failAuthentication) {
            throw cognitoError('NotAuthorizedException', 'Incorrect username or password.')
        }
        return this.runCreate(state)
    }

    async respondToCustomChallenge({ username, session, answer, client_metadata }) {
        const state = this.sessions.get(session)
        if (!state || state.user.username !== username) {
            throw cognitoError('NotAuthorizedException', 'Invalid session for the user, session is expired.')
        }
        this.sessions.delete(session) // single use, like Cognito

        const verdict = await verify.handler({
            userName: username,
            request: { privateChallengeParameters: state.current.privateChallengeParameters, challengeAnswer: answer },
            response: {},
        }, { cognito: this })

        state.history = [...state.history, {
            challengeName: 'CUSTOM_CHALLENGE',
            challengeResult: verdict.response.answerCorrect,
            challengeMetadata: state.current.challengeMetadata,
        }]

        const decision = await this.runDefine(state)
        if (decision.failAuthentication) {
            throw cognitoError('NotAuthorizedException', 'Incorrect username or password.')
        }
        if (decision.issueTokens) {
            const { sub, email, phone_number } = state.user.attributes
            return {
                AuthenticationResult: {
                    IdToken: encodeJwt({ sub, email, phone_number, given_name: 'Ada', family_name: 'Lovelace' }),
                    RefreshToken: 'rt',
                    AccessToken: 'at',
                },
            }
        }
        return this.runCreate(state, client_metadata)
    }
}

const PHONE_USER = {
    username: 'b0a7c1d2-0000-4000-8000-000000000001',
    password: 'Sup3rSecret!',
    attributes: {
        sub: 'b0a7c1d2-0000-4000-8000-000000000001',
        email: 'ada@example.com',
        email_verified: 'true',
        phone_number: '+15551234567',
        phone_number_verified: 'true',
    },
}

const post = (body) => ({ body: JSON.stringify(body) })
const parse = (result) => ({ status: result.statusCode, body: JSON.parse(result.body) })

let cognito
let notifier
const lastCode = () => notifier.sendOtp.mock.calls.at(-1)[0].otp
const wrongCode = () => (lastCode() === '000000' ? '111111' : '000000')

beforeEach(() => {
    jest.spyOn(console, 'error').mockImplementation(() => {})
    jest.spyOn(console, 'warn').mockImplementation(() => {})
    notifier = { sendOtp: jest.fn(async () => ({})) }
    cognito = new FakeCognito([structuredClone(PHONE_USER)], notifier)
})

afterEach(() => {
    jest.restoreAllMocks()
})

const startSignIn = async (body) => parse(await signIn.handler(post(body), { cognito }))
const submitOtp = async (body) => parse(await verifyOtp.handler(post(body), { cognito }))

describe('password + OTP sign-in, end to end', () => {
    // SMS-DISABLED (email-only testing): un-skip when SMS codes are re-enabled.
    it.skip('phone-number login: password, SMS code, tokens', async () => {
        const started = await startSignIn({ phone: PHONE_USER.attributes.phone_number, password: PHONE_USER.password })

        expect(started.status).toBe(200)
        expect(started.body).toMatchObject({
            challenge: 'OTP',
            channel: 'sms',
            destination: '+1******4567',
            codeLength: 6,
            attemptsRemaining: OTP_MAX_ATTEMPTS,
            message: 'A verification code has been sent to your phone',
        })
        expect(notifier.sendOtp).toHaveBeenCalledTimes(1)
        expect(notifier.sendOtp.mock.calls[0][0]).toMatchObject({ channel: 'sms', destination: '+15551234567' })

        const done = await submitOtp({ otp: lastCode(), session: started.body.session })

        expect(done.status).toBe(200)
        expect(done.body.idToken).toEqual(expect.any(String))
        expect(done.body.refreshToken).toBe('rt')
        expect(done.body.user).toMatchObject({ id: PHONE_USER.attributes.sub, phone: '+15551234567' })
        expect(done.body).not.toHaveProperty('accessToken')
    })

    it('email login: same flow, code goes by email', async () => {
        const started = await startSignIn({ email: 'ada@example.com', password: PHONE_USER.password })

        expect(started.body).toMatchObject({ channel: 'email', destination: 'a***@example.com' })
        expect(notifier.sendOtp.mock.calls[0][0]).toMatchObject({ channel: 'email', destination: 'ada@example.com' })

        const done = await submitOtp({ otp: lastCode(), session: started.body.session })
        expect(done.status).toBe(200)
    })

    it('wrong password: 401 and no code is sent', async () => {
        const started = await startSignIn({ phone: '+15551234567', password: 'nope' })

        expect(started.status).toBe(401)
        expect(started.body.message).toBe('Incorrect credentials')
        expect(notifier.sendOtp).not.toHaveBeenCalled()
    })

    it('unknown user: 401, indistinguishable from a wrong password', async () => {
        const started = await startSignIn({ phone: '+15550000000', password: 'whatever' })

        expect(started).toEqual({ status: 401, body: { message: 'Incorrect credentials' } })
    })

    it('wrong code then right code: retry with the new session, same code, no resend', async () => {
        const started = await startSignIn({ phone: '+15551234567', password: PHONE_USER.password })
        const code = lastCode()

        const miss = await submitOtp({ otp: wrongCode(), session: started.body.session })
        expect(miss.status).toBe(400)
        expect(miss.body).toMatchObject({ message: 'Incorrect verification code', attemptsRemaining: OTP_MAX_ATTEMPTS - 1 })
        expect(miss.body.session).not.toBe(started.body.session)

        const done = await submitOtp({ otp: code, session: miss.body.session })
        expect(done.status).toBe(200)
        expect(notifier.sendOtp).toHaveBeenCalledTimes(1)
    })

    it('a spent session cannot be replayed', async () => {
        const started = await startSignIn({ phone: '+15551234567', password: PHONE_USER.password })
        await submitOtp({ otp: wrongCode(), session: started.body.session })

        const replay = await submitOtp({ otp: lastCode(), session: started.body.session })
        expect(replay).toEqual({ status: 401, body: { message: 'Sign-in session has expired, please sign in again' } })
    })

    it(`${OTP_MAX_ATTEMPTS} wrong codes lock the sign-in, and the right code no longer works`, async () => {
        const started = await startSignIn({ phone: '+15551234567', password: PHONE_USER.password })
        let session = started.body.session
        let last

        for (let attempt = 1; attempt <= OTP_MAX_ATTEMPTS; attempt += 1) {
            last = await submitOtp({ otp: wrongCode(), session })
            session = last.body.session
            if (attempt < OTP_MAX_ATTEMPTS) {
                expect(last.body.attemptsRemaining).toBe(OTP_MAX_ATTEMPTS - attempt)
            }
        }

        expect(last.status).toBe(401)
        expect(last.body.message).toMatch(/too many incorrect attempts/)
        expect(last.body).not.toHaveProperty('session')
    })

    it('an expired code fails even when typed correctly', async () => {
        const now = Date.now()
        const clock = jest.spyOn(Date, 'now').mockReturnValue(now)
        const started = await startSignIn({ phone: '+15551234567', password: PHONE_USER.password })

        clock.mockReturnValue(now + OTP_TTL_SECONDS * 1000 + 1)
        const late = await submitOtp({ otp: lastCode(), session: started.body.session })

        expect(late.status).toBe(401)
        expect(late.body.message).toMatch(/code expired/)
    })

    it('signing in again sends a fresh code and the old session is unaffected by it', async () => {
        const first = await startSignIn({ phone: '+15551234567', password: PHONE_USER.password })
        const first_code = lastCode()
        const second = await startSignIn({ phone: '+15551234567', password: PHONE_USER.password })

        expect(notifier.sendOtp).toHaveBeenCalledTimes(2)
        expect(second.body.session).not.toBe(first.body.session)
        expect((await submitOtp({ otp: first_code, session: first.body.session })).status).toBe(200)
    })

    it('a user with no verified destination cannot sign in', async () => {
        cognito.users[0].attributes.phone_number_verified = 'false'
        cognito.users[0].attributes.email_verified = 'false'
        // Cognito wraps a trigger's exception as UserLambdaValidationException.
        const original = cognito.respondToCustomChallenge.bind(cognito)
        cognito.respondToCustomChallenge = async (args) => {
            try {
                return await original(args)
            } catch (error) {
                if (error.name === 'NotAuthorizedException') throw error
                throw cognitoError('UserLambdaValidationException', `CreateAuthChallenge failed with error ${error.message}`)
            }
        }

        const started = await startSignIn({ phone: '+15551234567', password: PHONE_USER.password })

        expect(started).toEqual({ status: 500, body: { message: 'Could not send the verification code, please try again' } })
    })
})
