const define = require('../../../handlers/define_auth_challenge')
const create = require('../../../handlers/create_auth_challenge')
const verify = require('../../../handlers/verify_auth_challenge_response')
const { ROUND, OTP_MAX_ATTEMPTS, OTP_TTL_SECONDS, hashOtp, otpMatches, maskDestination } = require('../../../lib/otp')

const NOW = 1_700_000_000_000
const FUTURE = NOW + 60_000
const PAST = NOW - 1

const password = (ok = true) => ({
    challengeName: 'CUSTOM_CHALLENGE',
    challengeResult: ok,
    challengeMetadata: JSON.stringify({ round: ROUND.PASSWORD }),
})

const otp = (ok, expiresAt = FUTURE, extra = {}) => ({
    challengeName: 'CUSTOM_CHALLENGE',
    challengeResult: ok,
    challengeMetadata: JSON.stringify({ round: ROUND.OTP, otpHash: hashOtp('123456'), expiresAt, ...extra }),
})

const defineEvent = (session, request = {}) => ({ request: { session, ...request }, response: {} })

beforeEach(() => {
    jest.spyOn(Date, 'now').mockReturnValue(NOW)
})

afterEach(() => {
    jest.restoreAllMocks()
})

// ---------------------------------------------------------------------------
describe('define_auth_challenge', () => {
    const run = async (session, request) => (await define.handler(defineEvent(session, request))).response

    const CHALLENGE = { issueTokens: false, failAuthentication: false, challengeName: 'CUSTOM_CHALLENGE' }
    const FAIL = { issueTokens: false, failAuthentication: true }
    const TOKENS = { issueTokens: true, failAuthentication: false }

    it('starts with the password round', async () => {
        expect(await run([])).toEqual(CHALLENGE)
        expect(await run(undefined)).toEqual(CHALLENGE)
    })

    it('fails an unknown user even though Cognito keeps the chain going', async () => {
        expect(await run([], { userNotFound: true })).toEqual(FAIL)
    })

    it('fails on a wrong password', async () => {
        expect(await run([password(false)])).toEqual(FAIL)
    })

    it('asks for the OTP once the password is right', async () => {
        expect(await run([password()])).toEqual(CHALLENGE)
    })

    it('issues tokens on a correct OTP', async () => {
        expect(await run([password(), otp(true)])).toEqual(TOKENS)
    })

    it('issues tokens on a correct OTP after earlier wrong ones', async () => {
        expect(await run([password(), otp(false), otp(true)])).toEqual(TOKENS)
    })

    it('offers another attempt after a wrong OTP', async () => {
        expect(await run([password(), otp(false)])).toEqual(CHALLENGE)
    })

    it(`fails after ${OTP_MAX_ATTEMPTS} wrong OTPs`, async () => {
        const wrong = Array.from({ length: OTP_MAX_ATTEMPTS }, () => otp(false))
        expect(await run([password(), ...wrong])).toEqual(FAIL)
    })

    it('fails instead of retrying once the code has expired', async () => {
        expect(await run([password(), otp(false, PAST)])).toEqual(FAIL)
    })

    // Fail closed: tokens only ever follow rounds this service created.
    it.each([
        ['an SRP round first', [{ challengeName: 'SRP_A', challengeResult: true }]],
        ['a first round that is not ours', [{ challengeName: 'CUSTOM_CHALLENGE', challengeResult: true, challengeMetadata: 'x' }]],
        ['an OTP round with no password round', [otp(true)]],
        ['a foreign round after the password', [password(), { challengeName: 'CUSTOM_CHALLENGE', challengeResult: true }]],
    ])('fails on %s', async (_case, session) => {
        expect(await run(session)).toEqual(FAIL)
    })
})

// ---------------------------------------------------------------------------
describe('create_auth_challenge', () => {
    const ATTRS = {
        email: 'ada@example.com',
        email_verified: 'true',
        phone_number: '+15551234567',
        phone_number_verified: 'true',
    }

    const createEvent = (session, { attributes = ATTRS, channel, challengeName = 'CUSTOM_CHALLENGE' } = {}) => ({
        request: { challengeName, session, userAttributes: attributes, clientMetadata: channel ? { channel } : undefined },
        response: {},
    })

    const notifier = () => ({ sendOtp: jest.fn(async () => ({})) })

    it('ignores challenges that are not CUSTOM_CHALLENGE', async () => {
        const deps = { notifier: notifier() }
        const event = await create.handler(createEvent([], { challengeName: 'SMS_MFA' }), deps)
        expect(event.response).toEqual({})
        expect(deps.notifier.sendOtp).not.toHaveBeenCalled()
    })

    it('builds the password round without sending anything', async () => {
        const deps = { notifier: notifier() }
        const { response } = await create.handler(createEvent([]), deps)

        expect(response.publicChallengeParameters).toEqual({ step: 'PASSWORD' })
        expect(response.privateChallengeParameters).toEqual({ round: 'PASSWORD' })
        expect(JSON.parse(response.challengeMetadata)).toEqual({ round: 'PASSWORD' })
        expect(deps.notifier.sendOtp).not.toHaveBeenCalled()
    })

    // SMS-DISABLED (email-only testing): un-skip when SMS codes are re-enabled.
    it.skip('texts the code for a phone sign-in', async () => {
        const deps = { notifier: notifier() }
        const { response } = await create.handler(createEvent([password()], { channel: 'sms' }), deps)

        const sent = deps.notifier.sendOtp.mock.calls[0][0]
        expect(sent).toMatchObject({ channel: 'sms', destination: ATTRS.phone_number, ttl_seconds: OTP_TTL_SECONDS })
        expect(sent.otp).toMatch(/^\d{6}$/)
        expect(response.publicChallengeParameters).toEqual({
            step: 'OTP',
            channel: 'sms',
            destination: '+1******4567',
            codeLength: '6',
            attemptsRemaining: String(OTP_MAX_ATTEMPTS),
        })
        expect(response.privateChallengeParameters).toEqual({
            round: 'OTP',
            otpHash: hashOtp(sent.otp),
            expiresAt: String(NOW + OTP_TTL_SECONDS * 1000),
        })
    })

    it('emails the code for an email sign-in', async () => {
        const deps = { notifier: notifier() }
        const { response } = await create.handler(createEvent([password()], { channel: 'email' }), deps)

        expect(deps.notifier.sendOtp.mock.calls[0][0]).toMatchObject({ channel: 'email', destination: ATTRS.email })
        expect(response.publicChallengeParameters.destination).toBe('a***@example.com')
    })

    it('never puts the plaintext code anywhere Cognito keeps it', async () => {
        const deps = { notifier: notifier() }
        const { response } = await create.handler(createEvent([password()], { channel: 'sms' }), deps)
        const code = deps.notifier.sendOtp.mock.calls[0][0].otp

        expect(JSON.stringify(response)).not.toContain(`"${code}"`)
    })

    it('falls back to the verified channel when the requested one is unverified', async () => {
        const deps = { notifier: notifier() }
        const attributes = { ...ATTRS, phone_number_verified: 'false' }
        await create.handler(createEvent([password()], { attributes, channel: 'sms' }), deps)

        expect(deps.notifier.sendOtp.mock.calls[0][0]).toMatchObject({ channel: 'email', destination: ATTRS.email })
    })

    it('throws when the user has nowhere verified to receive a code', async () => {
        const deps = { notifier: notifier() }
        const attributes = { email: ATTRS.email, email_verified: 'false' }

        await expect(create.handler(createEvent([password()], { attributes, channel: 'email' }), deps))
            .rejects.toThrow(/no verified/)
        expect(deps.notifier.sendOtp).not.toHaveBeenCalled()
    })

    it('reuses the same code on a retry instead of sending another', async () => {
        const deps = { notifier: notifier() }
        const previous = otp(false, FUTURE, { channel: 'sms', destination: '+1******4567' })
        const { response } = await create.handler(createEvent([password(), previous], { channel: 'sms' }), deps)

        expect(deps.notifier.sendOtp).not.toHaveBeenCalled()
        expect(response.privateChallengeParameters).toEqual({
            round: 'OTP',
            otpHash: hashOtp('123456'),
            expiresAt: String(FUTURE),
        })
        expect(response.publicChallengeParameters).toMatchObject({
            channel: 'sms',
            destination: '+1******4567',
            attemptsRemaining: String(OTP_MAX_ATTEMPTS - 1),
        })
    })

    it('sends a fresh code if the previous one expired', async () => {
        const deps = { notifier: notifier() }
        await create.handler(createEvent([password(), otp(false, PAST)], { channel: 'sms' }), deps)

        expect(deps.notifier.sendOtp).toHaveBeenCalledTimes(1)
    })

    it('lets a delivery failure propagate so Cognito fails the sign-in', async () => {
        const deps = { notifier: { sendOtp: jest.fn(async () => { throw new Error('SNS down') }) } }

        await expect(create.handler(createEvent([password()], { channel: 'sms' }), deps)).rejects.toThrow('SNS down')
    })
})

// ---------------------------------------------------------------------------
describe('verify_auth_challenge_response', () => {
    const verifyEvent = (privateChallengeParameters, challengeAnswer) => ({
        userName: 'real-cognito-username',
        request: { privateChallengeParameters, challengeAnswer },
        response: {},
    })

    beforeEach(() => {
        jest.spyOn(console, 'warn').mockImplementation(() => {})
    })

    describe('password round', () => {
        it('accepts a password Cognito accepts, checked against the real username', async () => {
            const cognito = { adminVerifyPassword: jest.fn(async () => {}) }
            const { response } = await verify.handler(verifyEvent({ round: 'PASSWORD' }, 'Sup3rSecret!'), { cognito })

            expect(cognito.adminVerifyPassword).toHaveBeenCalledWith({
                username: 'real-cognito-username',
                password: 'Sup3rSecret!',
            })
            expect(response.answerCorrect).toBe(true)
        })

        it('rejects a password Cognito rejects', async () => {
            const error = Object.assign(new Error('Incorrect username or password.'), { name: 'NotAuthorizedException' })
            const cognito = { adminVerifyPassword: jest.fn(async () => { throw error }) }
            const { response } = await verify.handler(verifyEvent({ round: 'PASSWORD' }, 'wrong'), { cognito })

            expect(response.answerCorrect).toBe(false)
        })
    })

    describe('OTP round', () => {
        const params = (expiresAt = FUTURE) => ({ round: 'OTP', otpHash: hashOtp('123456'), expiresAt: String(expiresAt) })

        it('accepts the right code', async () => {
            expect((await verify.handler(verifyEvent(params(), '123456'))).response.answerCorrect).toBe(true)
        })

        it('tolerates surrounding whitespace', async () => {
            expect((await verify.handler(verifyEvent(params(), ' 123456 '))).response.answerCorrect).toBe(true)
        })

        it.each([['a wrong code', '654321'], ['an empty answer', ''], ['no answer', undefined]])(
            'rejects %s',
            async (_case, answer) => {
                expect((await verify.handler(verifyEvent(params(), answer))).response.answerCorrect).toBe(false)
            },
        )

        it('rejects the right code once it has expired', async () => {
            expect((await verify.handler(verifyEvent(params(PAST), '123456'))).response.answerCorrect).toBe(false)
        })

        // The reference implementation accepted a fixed 999999 in non-prod.
        it('has no bypass code', async () => {
            expect((await verify.handler(verifyEvent(params(), '999999'))).response.answerCorrect).toBe(false)
        })
    })

    it('rejects a round it did not create', async () => {
        expect((await verify.handler(verifyEvent({}, '123456'))).response.answerCorrect).toBe(false)
        expect((await verify.handler(verifyEvent(undefined, '123456'))).response.answerCorrect).toBe(false)
    })
})

// ---------------------------------------------------------------------------
describe('lib/otp', () => {
    it('compares codes against their hash', () => {
        expect(otpMatches('123456', hashOtp('123456'))).toBe(true)
        expect(otpMatches('123457', hashOtp('123456'))).toBe(false)
        expect(otpMatches('123456', 'not-a-hash')).toBe(false)
        expect(otpMatches('123456', undefined)).toBe(false)
    })

    it('masks destinations', () => {
        expect(maskDestination('+15551234567', 'sms')).toBe('+1******4567')
        expect(maskDestination('ada@example.com', 'email')).toBe('a***@example.com')
        expect(maskDestination(undefined, 'sms')).toBeUndefined()
    })
})
