const Cognito = require('../lib/Cognito')
const { ROUND, otpMatches } = require('../lib/otp')

/**
 * Cognito VerifyAuthChallengeResponse trigger — judges the answer to the
 * round create_auth_challenge built; define_auth_challenge then decides what
 * the verdict means.
 *
 *   PASSWORD  challengeAnswer is the password sign_in.js submitted. Checked
 *             with ADMIN_USER_PASSWORD_AUTH, so the pool's own password
 *             policy, lockout and "user disabled" rules all still apply.
 *   OTP       challengeAnswer is the code the user typed, compared in
 *             constant time against the stored hash, and only before expiry.
 *
 * Unlike the reference implementation there is deliberately no bypass code:
 * a fixed OTP that works when a flag is set is one misconfigured environment
 * variable away from working in production.
 */
module.exports.handler = async (event, deps = {}) => {
    const { challengeAnswer, privateChallengeParameters = {} } = event.request
    event.response.answerCorrect = false

    if (privateChallengeParameters.round === ROUND.PASSWORD) {
        const cognito = deps.cognito || new Cognito()
        try {
            await cognito.adminVerifyPassword({ username: event.userName, password: challengeAnswer })
            event.response.answerCorrect = true
        } catch (error) {
            // Wrong password, disabled user, reset required... all mean "no".
            console.warn('verify-auth-challenge: password round rejected', error?.name)
        }
        return event
    }

    if (privateChallengeParameters.round === ROUND.OTP) {
        const not_expired = Date.now() < Number(privateChallengeParameters.expiresAt)
        event.response.answerCorrect = not_expired && otpMatches(challengeAnswer, privateChallengeParameters.otpHash)
        return event
    }

    return event
}
