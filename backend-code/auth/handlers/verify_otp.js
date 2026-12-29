const Cognito = require('../lib/cognito')
const { withErrorHandling } = require('../lib/handler_wrapper')
const { decodeSignInSession, encodeSignInSession } = require('../lib/sign_in_session')
const { ok, badRequest, unauthorized, response, parseBody, usernameFor, userFromIdToken } = require('../lib/helpers')

/**
 * POST /auth/verify-otp — two flows on one endpoint, told apart by `session`:
 *
 *   { otp, session }      Sign-in OTP (the session POST /auth/signin returned)
 *                         -> 200 { idToken, refreshToken, user }
 *                         -> 400 { message, session, attemptsRemaining } on a wrong code
 *                            while attempts remain; retry with the NEW session
 *                         -> 401 once attempts run out or the code expires
 *
 *   { identifier, otp }   Sign-up confirmation (the code Cognito sent at sign-up)
 *                         -> 200 { message }; sign in afterwards
 */
module.exports.handler = withErrorHandling(async (event, deps = {}) => {
    const body = parseBody(event)
    const cognito = deps.cognito || new Cognito()

    if (body?.session !== undefined) {
        return verifySignInOtp(body, cognito)
    }
    return confirmSignUp(body, cognito)
})

async function verifySignInOtp(body, cognito) {
    if (!body.otp) {
        return badRequest('otp and session are required')
    }

    const pending = decodeSignInSession(body.session)
    if (!pending) {
        return badRequest('Invalid sign-in session, please sign in again')
    }

    let result
    try {
        result = await cognito.respondToCustomChallenge({
            username: pending.username,
            session: pending.session,
            answer: String(body.otp).trim(),
        })
    } catch (error) {
        // define_auth_challenge ended the chain: attempts used up or the code
        // expired. Cognito words that as "Incorrect username or password",
        // which would mislead here. Session expiry keeps the wrapper's message.
        if (error?.name === 'NotAuthorizedException' && !/session/i.test(error.message || '')) {
            return unauthorized('Verification failed — too many incorrect attempts or the code expired. Please sign in again')
        }
        throw error
    }

    if (result.AuthenticationResult) {
        return ok({
            idToken: result.AuthenticationResult.IdToken,
            refreshToken: result.AuthenticationResult.RefreshToken,
            user: userFromIdToken(result.AuthenticationResult.IdToken),
        })
    }

    // Wrong code, attempts left. Cognito issued a new Session for the next
    // round; the old one is spent, so the client must retry with this one.
    return response(400, {
        message: 'Incorrect verification code',
        session: encodeSignInSession({ session: result.Session, username: pending.username }),
        attemptsRemaining: Number(result.ChallengeParameters?.attemptsRemaining ?? 0),
    })
}

async function confirmSignUp(body, cognito) {
    if (!body?.identifier || !body?.otp) {
        return badRequest('identifier and otp are required')
    }

    // The alias only resolves once the user is CONFIRMED, which is precisely
    // what this call is about to do — so name the user the way sign_up.js
    // created it. Passing the raw identifier here makes Cognito reply
    // ExpiredCodeException, since it won't say the user was never found.
    const username = usernameFor(body.identifier)

    console.log('verify-otp: confirming', { identifier: body.identifier, username })
    await cognito.confirmSignUp({ username, code: body.otp })

    return ok({ message: 'Account verified — you can sign in now' })
}
