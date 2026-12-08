const { handler } = require('../../../handlers/sign_in')
const { decodeSignInSession } = require('../../../lib/sign_in_session')

const EMAIL = 'ada@example.com'
const PHONE = '+15551234567'
const PASSWORD = 'Sup3rSecret!'
const REAL_USERNAME = 'b0a7c1d2-0000-4000-8000-000000000001'

const event = (body) => ({ body: body === undefined ? null : JSON.stringify(body) })

const cognitoError = (name, message = name) => {
    const error = new Error(message)
    error.name = name
    return error
}

const passwordRound = () => ({
    ChallengeName: 'CUSTOM_CHALLENGE',
    Session: 'sess_password',
    ChallengeParameters: { step: 'PASSWORD', USERNAME: REAL_USERNAME },
})

const otpRound = (overrides = {}) => ({
    ChallengeName: 'CUSTOM_CHALLENGE',
    Session: 'sess_otp',
    ChallengeParameters: {
        step: 'OTP',
        channel: 'sms',
        destination: '+1******4567',
        codeLength: '6',
        attemptsRemaining: '3',
        USERNAME: REAL_USERNAME,
        ...overrides,
    },
})

const fakeCognito = ({ initiate = async () => passwordRound(), respond = async () => otpRound() } = {}) => ({
    initiateCustomAuth: jest.fn(initiate),
    respondToCustomChallenge: jest.fn(respond),
})

beforeAll(() => {
    jest.spyOn(console, 'error').mockImplementation(() => {})
})

describe('POST /auth/signin', () => {
    it.each([
        ['email/phone', { password: PASSWORD }],
        ['password', { email: EMAIL }],
        ['both', {}],
    ])('400s when %s is missing, without reaching Cognito', async (_case, body) => {
        const cognito = fakeCognito()

        const result = await handler(event(body), { cognito })

        expect(result.statusCode).toBe(400)
        expect(cognito.initiateCustomAuth).not.toHaveBeenCalled()
    })

    it('starts CUSTOM_AUTH with the identifier as typed, letting Cognito resolve the alias', async () => {
        const cognito = fakeCognito()

        await handler(event({ email: EMAIL, password: PASSWORD }), { cognito })

        expect(cognito.initiateCustomAuth).toHaveBeenCalledWith(EMAIL)
    })

    /**
     * The alias is not the Cognito username; RespondToAuthChallenge and its
     * SECRET_HASH need the real one, which only the first response carries.
     */
    it('answers the password round as the real username Cognito returned', async () => {
        const cognito = fakeCognito()

        await handler(event({ email: EMAIL, password: PASSWORD }), { cognito })

        expect(cognito.respondToCustomChallenge).toHaveBeenCalledWith({
            username: REAL_USERNAME,
            session: 'sess_password',
            answer: PASSWORD,
            client_metadata: { channel: 'email' },
        })
    })

    it('asks for SMS delivery on a phone-number login', async () => {
        const cognito = fakeCognito()

        await handler(event({ phone: PHONE, password: PASSWORD }), { cognito })

        expect(cognito.initiateCustomAuth).toHaveBeenCalledWith(PHONE)
        expect(cognito.respondToCustomChallenge.mock.calls[0][0].client_metadata).toEqual({ channel: 'sms' })
    })

    it('returns the OTP challenge and an opaque session — no tokens yet', async () => {
        const cognito = fakeCognito()

        const result = await handler(event({ phone: PHONE, password: PASSWORD }), { cognito })
        const body = JSON.parse(result.body)

        expect(result.statusCode).toBe(200)
        expect(body).toEqual({
            message: 'A verification code has been sent to your phone',
            challenge: 'OTP',
            session: expect.any(String),
            channel: 'sms',
            destination: '+1******4567',
            codeLength: 6,
            attemptsRemaining: 3,
        })
        expect(body).not.toHaveProperty('idToken')
        expect(decodeSignInSession(body.session)).toEqual({ session: 'sess_otp', username: REAL_USERNAME })
    })

    it('says "email" when the code was emailed', async () => {
        const cognito = fakeCognito({ respond: async () => otpRound({ channel: 'email', destination: 'a***@example.com' }) })

        const result = await handler(event({ email: EMAIL, password: PASSWORD }), { cognito })

        expect(JSON.parse(result.body).message).toBe('A verification code has been sent to your email')
    })

    it('falls back to the identifier if Cognito omits USERNAME', async () => {
        const cognito = fakeCognito({ initiate: async () => ({ ...passwordRound(), ChallengeParameters: {} }) })

        await handler(event({ email: EMAIL, password: PASSWORD }), { cognito })

        expect(cognito.respondToCustomChallenge.mock.calls[0][0].username).toBe(EMAIL)
    })

    // Only reachable when the pool's triggers are not this service's.
    it('400s when Cognito answers with something other than our OTP round', async () => {
        const cognito = fakeCognito({ respond: async () => ({ ChallengeName: 'SMS_MFA', Session: 's' }) })

        const result = await handler(event({ email: EMAIL, password: PASSWORD }), { cognito })

        expect(result.statusCode).toBe(400)
        expect(JSON.parse(result.body).message).toBe('Additional verification required: SMS_MFA')
    })

    describe('Cognito failures', () => {
        it('maps a wrong password (chain failed) to 401 with a non-committal message', async () => {
            const cognito = fakeCognito({
                respond: async () => { throw cognitoError('NotAuthorizedException', 'Incorrect username or password.') },
            })

            const result = await handler(event({ email: EMAIL, password: 'wrong' }), { cognito })

            expect(result.statusCode).toBe(401)
            expect(JSON.parse(result.body).message).toBe('Incorrect credentials')
        })

        it('maps an unconfirmed account to 400', async () => {
            const cognito = fakeCognito({ initiate: async () => { throw cognitoError('UserNotConfirmedException') } })

            const result = await handler(event({ email: EMAIL, password: PASSWORD }), { cognito })

            expect(result.statusCode).toBe(400)
            expect(JSON.parse(result.body).message).toBe('Account is not confirmed')
        })

        it('maps a disabled account to 401 saying so', async () => {
            const cognito = fakeCognito({
                initiate: async () => { throw cognitoError('NotAuthorizedException', 'User is disabled.') },
            })

            const result = await handler(event({ email: EMAIL, password: PASSWORD }), { cognito })

            expect(result.statusCode).toBe(401)
            expect(JSON.parse(result.body).message).toBe('This account has been disabled')
        })

        it('maps a failed code delivery to 500 without leaking the trigger error', async () => {
            const cognito = fakeCognito({
                respond: async () => {
                    throw cognitoError('UserLambdaValidationException', 'CreateAuthChallenge failed with error SES identity not verified.')
                },
            })

            const result = await handler(event({ phone: PHONE, password: PASSWORD }), { cognito })

            expect(result.statusCode).toBe(500)
            expect(JSON.parse(result.body).message).toBe('Could not send the verification code, please try again')
        })

        it('maps rate limiting to 400', async () => {
            const cognito = fakeCognito({ initiate: async () => { throw cognitoError('TooManyRequestsException') } })

            const result = await handler(event({ email: EMAIL, password: PASSWORD }), { cognito })

            expect(result.statusCode).toBe(400)
            expect(JSON.parse(result.body).message).toBe('Too many attempts, please try again later')
        })
    })
})
