'use strict';

const { buildMetadata, createRecordId, getClaims, normalizeEmail, parseBody, response, sanitizeAccount } = require('./common');

function createStudentHandler({ ddb, s3, commands, env }) {
    const { PutCommand, PutObjectCommand } = commands;

    return async function handler(event) {
        const claims = getClaims(event);
        const email = normalizeEmail(claims.email);
        if (claims.token_use !== 'id'
            || (claims.email_verified !== true && claims.email_verified !== 'true')
            || !email) {
            return response(403, { error: 'A verified student email is required for cloud sync.' });
        }

        const parsed = parseBody(event);
        if (parsed.tooLarge) return response(413, { error: 'The account snapshot exceeds the 4 MB limit.' });
        if (parsed.error) return response(400, { error: parsed.error });
        if (!parsed.value || parsed.value.consentAccepted !== true) {
            return response(400, { error: 'Explicit consent is required before cloud sync.' });
        }
        let account;
        try {
            account = sanitizeAccount(parsed.value && parsed.value.account);
        } catch (error) {
            return response(400, { error: error.message });
        }
        if (normalizeEmail(account.contact) !== email) {
            return response(403, { error: 'The verified email must match the account contact before syncing.' });
        }

        try {
            const recordId = createRecordId(email, account.studentId);
            const updatedAt = new Date().toISOString();
            const metadata = buildMetadata(account, recordId, updatedAt, 'student-sync');
            await s3.send(new PutObjectCommand({
                Bucket: env.DATA_BUCKET,
                Key: metadata.s3Key,
                Body: JSON.stringify(account),
                ContentType: 'application/json',
                ServerSideEncryption: 'aws:kms',
                SSEKMSKeyId: env.DATA_KMS_KEY_ARN
            }));
            await ddb.send(new PutCommand({
                TableName: env.STUDENTS_TABLE,
                Item: metadata
            }));
            return response(200, { synced: true, updatedAt });
        } catch (error) {
            console.error(JSON.stringify({
                event: 'student_sync_failure',
                requestId: event.requestContext && event.requestContext.requestId,
                errorName: error.name || 'Error'
            }));
            return response(500, { error: 'The account could not be synchronized.' });
        }
    };
}

module.exports = { createStudentHandler };
