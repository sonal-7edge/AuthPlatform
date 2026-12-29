const crypto = require('crypto')

/**
 * Shared by the three CUSTOM_AUTH triggers (define / create / verify), so the
 * markers they pass each other through challengeMetadata can't drift apart.
 *
 * The chain has two rounds, both CUSTOM_CHALLENGE as far as Cognito knows:
 *   PASSWORD — answered server-side by sign_in.js, never seen by the client
 *   OTP      — answered by the user through verify-otp, up to OTP_MAX_ATTEMPTS times
 */
const ROUND = {
    PASSWORD: 'PASSWORD',
    OTP: 'OTP',
}

const OTP_LENGTH = 6
const OTP_TTL_SECONDS = Number(process.env.OTP_TTL_SECONDS || 300)
const OTP_MAX_ATTEMPTS = Number(process.env.OTP_MAX_ATTEMPTS || 3)

/** Uniform 6-digit code from the CSPRNG — Math.random() is guessable. */
function generateOtp() {
    return String(crypto.randomInt(0, 10 ** OTP_LENGTH)).padStart(OTP_LENGTH, '0')
}

/**
 * Only the hash ever leaves create_auth_challenge. challengeMetadata and
 * privateChallengeParameters never reach the client, but they do land in
 * the trigger event and therefore in any log line that prints it.
 */
function hashOtp(otp) {
    return crypto.createHash('sha256').update(String(otp)).digest('hex')
}

/** Constant-time comparison of a typed code against a stored hash. */
function otpMatches(answer, expected_hash) {
    if (!answer || !expected_hash) {
        return false
    }
    const actual = Buffer.from(hashOtp(String(answer).trim()), 'hex')
    const expected = Buffer.from(String(expected_hash), 'hex')
    return actual.length === expected.length && crypto.timingSafeEqual(actual, expected)
}

/**
 * challengeMetadata is a free-form string Cognito replays to define/create in
 * event.request.session. Every round this service creates writes JSON with a
 * `round` field; anything unparseable is treated as "not ours".
 */
function parseMetadata(raw) {
    try {
        const parsed = JSON.parse(raw)
        return parsed && typeof parsed === 'object' ? parsed : {}
    } catch {
        return {}
    }
}

function roundOf(session_entry) {
    return parseMetadata(session_entry?.challengeMetadata).round
}

/**
 * Enough of the destination for the user to recognise it, not enough to
 * harvest it: "+1******4567", "a***@example.com".
 */
function maskDestination(destination, channel) {
    if (!destination) {
        return undefined
    }
    if (channel === 'sms') {
        const visible = destination.slice(-4)
        const prefix = destination.startsWith('+') ? destination.slice(0, 2) : ''
        return `${prefix}${'*'.repeat(Math.max(destination.length - prefix.length - 4, 0))}${visible}`
    }
    const [local, domain] = destination.split('@')
    return `${local.slice(0, 1)}***@${domain}`
}

module.exports = {
    ROUND,
    OTP_LENGTH,
    OTP_TTL_SECONDS,
    OTP_MAX_ATTEMPTS,
    generateOtp,
    hashOtp,
    otpMatches,
    parseMetadata,
    roundOf,
    maskDestination,
}
