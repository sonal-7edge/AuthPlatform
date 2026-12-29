const { ROUND, OTP_MAX_ATTEMPTS, parseMetadata, roundOf } = require('../lib/otp')

/**
 * Cognito DefineAuthChallenge trigger — the state machine of the CUSTOM_AUTH
 * chain. Reads the rounds already played (event.request.session) and decides
 * what happens next:
 *
 *   []                                  -> PASSWORD round
 *   [PASSWORD:fail]                     -> fail (wrong password)
 *   [PASSWORD:ok]                       -> OTP round (create_auth_challenge sends the code)
 *   [PASSWORD:ok, ..., OTP:ok]          -> issue tokens
 *   [PASSWORD:ok, OTP:fail x N]         -> another OTP round while N < OTP_MAX_ATTEMPTS
 *                                          and the code has not expired, otherwise fail
 *
 * Mirrors the reference (Zoodpay Admin_Web) password-then-OTP chain, except
 * the password round is a CUSTOM_CHALLENGE too: this service authenticates
 * server-side via AdminInitiateAuth, so there is no client SRP exchange to
 * hand PASSWORD_VERIFIER to.
 *
 * Anything it does not recognise fails closed — a round this service did not
 * create must never lead to tokens.
 */
function issueChallenge(event) {
    event.response.issueTokens = false
    event.response.failAuthentication = false
    event.response.challengeName = 'CUSTOM_CHALLENGE'
    return event
}

function fail(event) {
    event.response.issueTokens = false
    event.response.failAuthentication = true
    return event
}

function issueTokens(event) {
    event.response.issueTokens = true
    event.response.failAuthentication = false
    return event
}

const isCustom = (entry) => entry?.challengeName === 'CUSTOM_CHALLENGE'

module.exports.handler = async (event) => {
    // With PreventUserExistenceErrors on, Cognito still runs the chain for an
    // unknown user so the response time gives nothing away. Never let it pass.
    if (event.request.userNotFound) {
        return fail(event)
    }

    const session = event.request.session || []

    if (session.length === 0) {
        return issueChallenge(event)
    }

    const [password_round, ...otp_rounds] = session

    if (!isCustom(password_round) || roundOf(password_round) !== ROUND.PASSWORD || !password_round.challengeResult) {
        return fail(event)
    }

    if (otp_rounds.length === 0) {
        return issueChallenge(event)
    }

    if (!otp_rounds.every((entry) => isCustom(entry) && roundOf(entry) === ROUND.OTP)) {
        return fail(event)
    }

    const last = otp_rounds[otp_rounds.length - 1]

    if (last.challengeResult) {
        return issueTokens(event)
    }

    if (otp_rounds.length >= OTP_MAX_ATTEMPTS) {
        return fail(event)
    }

    // Retries reuse the same code (see create_auth_challenge.js), so once it
    // has expired another round could only ever fail. End it here and make
    // the user sign in again, which sends a fresh code.
    const { expiresAt } = parseMetadata(last.challengeMetadata)
    if (!expiresAt || Date.now() >= Number(expiresAt)) {
        return fail(event)
    }

    return issueChallenge(event)
}
