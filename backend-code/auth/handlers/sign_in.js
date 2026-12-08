const Cognito = require('../lib/cognito')
const { withErrorHandling } = require('../lib/handler_wrapper')
const { encodeSignInSession } = require('../lib/sign_in_session')
const { ok, badRequest, parseBody, resolveIdentifier } = require('../lib/helpers')

/**
 * POST /auth/signin — { email|phone, password }
 *                  -> { message, challenge: 'OTP', session, channel, destination, codeLength, attemptsRemaining }
 *
 * Step one of password + OTP sign-in, on Cognito's CUSTOM_AUTH chain
 * (define/create/verify_auth_challenge triggers):
 *
 *   1. AdminInitiateAuth(CUSTOM_AUTH)           -> PASSWORD round
 *   2. AdminRespondToAuthChallenge(password)    -> verify trigger checks it;
 *                                                  create trigger sends the OTP
 *
 * Both happen inside this one request, so the client never sees the password
 * round. A wrong password ends the chain and Cognito raises
 * NotAuthorizedException, which handler_wrapper maps to 401. An unconfirmed
 * account raises UserNotConfirmedException, which handler_wrapper maps to 400
 * "Account is not confirmed" — the client should send the user back through
 * verify-otp.
 *
 * Phone-number login is the same request with `phone` instead of `email`:
 * the code is then texted rather than emailed. The client finishes with
 * POST /auth/verify-otp { otp, session }.
 */
module.exports.handler = withErrorHandling(async (event, deps = {}) => {
    const body = parseBody(event)
    const { identifier, identifier_type } = resolveIdentifier(body)

    if (!identifier || !body?.password) {
        return badRequest('email or phone, and password, are required')
    }

    const cognito = deps.cognito || new Cognito()

    const start = await cognito.initiateCustomAuth(identifier)
    // The alias the user typed is not their Cognito username; every later
    // round (and SECRET_HASH) needs the real one, which Cognito returns here.
    const username = start.ChallengeParameters?.USERNAME || identifier

    const otp_round = await cognito.respondToCustomChallenge({
        username,
        session: start.Session,
        answer: body.password,
        client_metadata: { channel: identifier_type === 'phone' ? 'sms' : 'email' },
    })

    const params = otp_round.ChallengeParameters || {}
    if (otp_round.ChallengeName !== 'CUSTOM_CHALLENGE' || params.step !== 'OTP') {
        // Only reachable if the pool's triggers are not this service's.
        return badRequest(`Additional verification required: ${otp_round.ChallengeName || 'unknown'}`)
    }

    return ok({
        message: params.channel === 'sms'
            ? 'A verification code has been sent to your phone'
            : 'A verification code has been sent to your email',
        challenge: 'OTP',
        session: encodeSignInSession({ session: otp_round.Session, username }),
        channel: params.channel,
        destination: params.destination,
        codeLength: Number(params.codeLength),
        attemptsRemaining: Number(params.attemptsRemaining),
    })
})
