/**
 * The `session` handed to the client between POST /auth/signin and
 * POST /auth/verify-otp.
 *
 * Cognito's own Session string is useless on its own: RespondToAuthChallenge
 * also needs the user's real Cognito username (not the email/phone alias
 * typed in), and SECRET_HASH has to be computed from that same username. So
 * both travel together in one opaque base64url blob.
 *
 * Nothing here is secret and nothing needs signing: Cognito binds its Session
 * to the user it was issued for, so editing the username only gets the
 * request rejected. Carrying it on the client is what lets every Lambda
 * container finish a sign-in another one started — the previous design kept
 * it in an in-memory Map, which a cold start or a second container lost.
 */
function encodeSignInSession({ session, username }) {
    return Buffer.from(JSON.stringify({ s: session, u: username })).toString('base64url')
}

/** Returns null for anything that isn't a session this service issued. */
function decodeSignInSession(token) {
    if (typeof token !== 'string' || !token) {
        return null
    }
    try {
        const { s, u } = JSON.parse(Buffer.from(token, 'base64url').toString('utf8'))
        return typeof s === 'string' && s && typeof u === 'string' && u ? { session: s, username: u } : null
    } catch {
        return null
    }
}

module.exports = { encodeSignInSession, decodeSignInSession }
