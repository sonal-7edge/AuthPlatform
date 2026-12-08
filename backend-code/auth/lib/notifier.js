const { SNSClient, PublishCommand } = require('@aws-sdk/client-sns')
const { SESv2Client, SendEmailCommand } = require('@aws-sdk/client-sesv2')

const region = process.env.AWS_REGION || 'us-east-1'
const snsClient = new SNSClient({ region })
const sesClient = new SESv2Client({ region })

/**
 * Delivers the sign-in OTP for create_auth_challenge.js.
 *
 * This exists because Cognito's own sender only delivers messages Cognito
 * composes (sign-up codes, forgot-password codes). A CUSTOM_AUTH challenge
 * is ours, so we have to send it ourselves:
 *   sms   -> SNS direct publish (Transactional, so it isn't dropped as marketing)
 *   email -> SES v2 from OTP_FROM_EMAIL, which must be a verified SES identity
 *
 * Swap providers (Twilio, SendGrid...) by passing create_auth_challenge a
 * different `{ sendOtp }` through its deps argument.
 */
function message(otp, ttl_seconds) {
    const minutes = Math.max(Math.round(ttl_seconds / 60), 1)
    return `Your sign-in code is ${otp}. It expires in ${minutes} minute${minutes === 1 ? '' : 's'}. Do not share it with anyone.`
}

async function sendSms({ destination, otp, ttl_seconds }) {
    const attributes = {
        'AWS.SNS.SMS.SMSType': { DataType: 'String', StringValue: 'Transactional' },
    }
    if (process.env.SMS_SENDER_ID) {
        attributes['AWS.SNS.SMS.SenderID'] = { DataType: 'String', StringValue: process.env.SMS_SENDER_ID }
    }
    return snsClient.send(new PublishCommand({
        PhoneNumber: destination,
        Message: message(otp, ttl_seconds),
        MessageAttributes: attributes,
    }))
}

async function sendEmail({ destination, otp, ttl_seconds }) {
    if (!process.env.OTP_FROM_EMAIL) {
        throw new Error('OTP_FROM_EMAIL is not configured — cannot email a sign-in code')
    }
    return sesClient.send(new SendEmailCommand({
        FromEmailAddress: process.env.OTP_FROM_EMAIL,
        Destination: { ToAddresses: [destination] },
        Content: {
            Simple: {
                Subject: { Data: 'Your sign-in code' },
                Body: { Text: { Data: message(otp, ttl_seconds) } },
            },
        },
    }))
}

function createDefaultNotifier() {
    return {
        async sendOtp({ channel, destination, otp, ttl_seconds }) {
            return channel === 'sms'
                ? sendSms({ destination, otp, ttl_seconds })
                : sendEmail({ destination, otp, ttl_seconds })
        },
    }
}

module.exports = { createDefaultNotifier, message }
