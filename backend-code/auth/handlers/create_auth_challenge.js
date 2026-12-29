const { createDefaultNotifier } = require('../lib/notifier')
const {
    ROUND,
    OTP_LENGTH,
    OTP_TTL_SECONDS,
    OTP_MAX_ATTEMPTS,
    generateOtp,
    hashOtp,
    parseMetadata,
    maskDestination,
} = require('../lib/otp')

/**
 * Where the code can go: only to an attribute Cognito has verified, so a
 * sign-in code is never sent to an address the user has not proven they own.
 */
function availableChannels(attributes = {}) {
    const channels = {}
    // SMS-DISABLED (email-only testing): codes go by email only for now, even
    // for phone-number sign-in. Uncomment to text them again — and restore
    // sns:Publish on TriggerExecutionRole in template.yaml.
    // if (attributes.phone_number && attributes.phone_number_verified === 'true') {
    //     channels.sms = attributes.phone_number
    // }
    if (attributes.email && attributes.email_verified === 'true') {
        channels.email = attributes.email
    }
    return channels
}

/**
 * Text the code to someone who signed in with their phone number, email it to
 * someone who used their email. sign_in.js says which via clientMetadata; if
 * that channel is not available, fall back to whichever verified one is.
 */
function pickChannel(attributes, requested) {
    const channels = availableChannels(attributes)
    const channel = channels[requested] ? requested : Object.keys(channels)[0]
    return channel ? { channel, destination: channels[channel] } : null
}

/**
 * Cognito CreateAuthChallenge trigger — builds the round define_auth_challenge
 * just asked for.
 *
 *   session = []           PASSWORD round. Nothing is sent; sign_in.js answers
 *                          it with the password straight away.
 *   session = [PASSWORD]   OTP round. Generate a code, send it, keep its hash.
 *   session = [.., OTP]    OTP retry. Reuse the same code until it expires,
 *                          as the reference implementation does — a wrong
 *                          guess should not trigger another SMS/email.
 *
 * The code itself is never stored: privateChallengeParameters (read by
 * verify_auth_challenge_response) and challengeMetadata (replayed into the
 * next round's session) carry only its hash and expiry.
 */
module.exports.handler = async (event, deps = {}) => {
    if (event.request.challengeName !== 'CUSTOM_CHALLENGE') {
        return event
    }

    const session = event.request.session || []

    if (session.length === 0) {
        event.response.publicChallengeParameters = { step: ROUND.PASSWORD }
        event.response.privateChallengeParameters = { round: ROUND.PASSWORD }
        event.response.challengeMetadata = JSON.stringify({ round: ROUND.PASSWORD })
        return event
    }

    const previous_otp_rounds = session
        .map((entry) => parseMetadata(entry.challengeMetadata))
        .filter((metadata) => metadata.round === ROUND.OTP)
    const previous = previous_otp_rounds[previous_otp_rounds.length - 1]

    let otp_hash, expires_at, channel, masked_destination

    if (previous?.otpHash && Number(previous.expiresAt) > Date.now()) {
        ({ otpHash: otp_hash, expiresAt: expires_at, channel, destination: masked_destination } = previous)
    } else {
        const target = pickChannel(event.request.userAttributes, event.request.clientMetadata?.channel)
        if (!target) {
            // Surfaces to the caller as UserLambdaValidationException, which
            // handler_wrapper turns into a generic "could not send" error.
            throw new Error('User has no verified phone number or email to send a sign-in code to')
        }

        const otp = generateOtp()
        const notifier = deps.notifier || createDefaultNotifier()
        await notifier.sendOtp({
            channel: target.channel,
            destination: target.destination,
            otp,
            ttl_seconds: OTP_TTL_SECONDS,
        })

        otp_hash = hashOtp(otp)
        expires_at = Date.now() + OTP_TTL_SECONDS * 1000
        channel = target.channel
        masked_destination = maskDestination(target.destination, target.channel)
    }

    const attempts_remaining = Math.max(OTP_MAX_ATTEMPTS - previous_otp_rounds.length, 0)

    // Every value Cognito accepts here must be a string.
    event.response.publicChallengeParameters = {
        step: ROUND.OTP,
        channel,
        destination: masked_destination,
        codeLength: String(OTP_LENGTH),
        attemptsRemaining: String(attempts_remaining),
    }
    event.response.privateChallengeParameters = {
        round: ROUND.OTP,
        otpHash: otp_hash,
        expiresAt: String(expires_at),
    }
    event.response.challengeMetadata = JSON.stringify({
        round: ROUND.OTP,
        otpHash: otp_hash,
        expiresAt: expires_at,
        channel,
        destination: masked_destination,
    })
    return event
}
