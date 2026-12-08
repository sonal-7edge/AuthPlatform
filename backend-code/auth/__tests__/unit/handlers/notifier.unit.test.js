const { mockClient } = require('aws-sdk-client-mock')
const { SNSClient, PublishCommand } = require('@aws-sdk/client-sns')
const { SESv2Client, SendEmailCommand } = require('@aws-sdk/client-sesv2')
const { createDefaultNotifier, message } = require('../../../lib/notifier')

const sns = mockClient(SNSClient)
const ses = mockClient(SESv2Client)

const ENV = { ...process.env }

beforeEach(() => {
    sns.reset()
    ses.reset()
    process.env = { ...ENV, OTP_FROM_EMAIL: 'no-reply@example.com' }
})

afterAll(() => {
    process.env = ENV
})

describe('lib/notifier', () => {
    it('texts the code via SNS as a Transactional SMS', async () => {
        sns.on(PublishCommand).resolves({ MessageId: 'm1' })

        await createDefaultNotifier().sendOtp({ channel: 'sms', destination: '+15551234567', otp: '123456', ttl_seconds: 300 })

        const input = sns.commandCalls(PublishCommand)[0].args[0].input
        expect(input.PhoneNumber).toBe('+15551234567')
        expect(input.Message).toContain('123456')
        expect(input.MessageAttributes['AWS.SNS.SMS.SMSType'].StringValue).toBe('Transactional')
        expect(input.MessageAttributes).not.toHaveProperty(['AWS.SNS.SMS.SenderID'])
        expect(ses.commandCalls(SendEmailCommand)).toHaveLength(0)
    })

    it('adds the sender id when configured', async () => {
        process.env.SMS_SENDER_ID = 'ACME'
        sns.on(PublishCommand).resolves({})

        await createDefaultNotifier().sendOtp({ channel: 'sms', destination: '+15551234567', otp: '123456', ttl_seconds: 300 })

        const input = sns.commandCalls(PublishCommand)[0].args[0].input
        expect(input.MessageAttributes['AWS.SNS.SMS.SenderID'].StringValue).toBe('ACME')
    })

    it('emails the code via SES from OTP_FROM_EMAIL', async () => {
        ses.on(SendEmailCommand).resolves({})

        await createDefaultNotifier().sendOtp({ channel: 'email', destination: 'ada@example.com', otp: '123456', ttl_seconds: 300 })

        const input = ses.commandCalls(SendEmailCommand)[0].args[0].input
        expect(input.FromEmailAddress).toBe('no-reply@example.com')
        expect(input.Destination.ToAddresses).toEqual(['ada@example.com'])
        expect(input.Content.Simple.Body.Text.Data).toContain('123456')
        expect(sns.commandCalls(PublishCommand)).toHaveLength(0)
    })

    it('refuses to email without a sender configured', async () => {
        delete process.env.OTP_FROM_EMAIL

        await expect(createDefaultNotifier().sendOtp({ channel: 'email', destination: 'a@b.c', otp: '1', ttl_seconds: 60 }))
            .rejects.toThrow(/OTP_FROM_EMAIL/)
    })

    it('words the expiry in minutes', () => {
        expect(message('123456', 300)).toContain('expires in 5 minutes')
        expect(message('123456', 60)).toContain('expires in 1 minute.')
    })
})
