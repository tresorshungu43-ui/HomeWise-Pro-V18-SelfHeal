'use strict';

const {
    MAX_ACCOUNTS_PER_IMPORT,
    buildMetadata,
    createRecordId,
    decodeCursor,
    encodeCursor,
    finiteNumber,
    getClaims,
    normalizeEmail,
    parseBody,
    purgeObjectVersions,
    response,
    sanitizeAccount
} = require('./common');

function createOwnerHandler({ ddb, s3, commands, env }) {
    const {
        DeleteCommand,
        DeleteObjectsCommand,
        GetCommand,
        GetObjectCommand,
        ListObjectVersionsCommand,
        PutCommand,
        QueryCommand,
        PutObjectCommand
    } = commands;

    async function readAllRecords() {
        const records = [];
        let lastEvaluatedKey;
        do {
            const result = await ddb.send(new QueryCommand({
                TableName: env.STUDENTS_TABLE,
                IndexName: 'ByUpdateTime',
                KeyConditionExpression: 'allUsers = :all',
                ExpressionAttributeValues: { ':all': 'ALL' },
                ExclusiveStartKey: lastEvaluatedKey
            }));
            records.push(...(result.Items || []));
            lastEvaluatedKey = result.LastEvaluatedKey;
        } while (lastEvaluatedKey && records.length < 10000);
        if (lastEvaluatedKey) throw new Error('Dashboard summary exceeded the supported record count.');
        return records;
    }

    async function importLocalData(event) {
        const parsed = parseBody(event);
        if (parsed.tooLarge) return response(413, { error: 'The import exceeds the 4 MB limit.' });
        if (parsed.error) return response(400, { error: parsed.error });
        const accounts = parsed.value && parsed.value.root && parsed.value.root.accounts;
        if (!accounts || typeof accounts !== 'object' || Array.isArray(accounts)) {
            return response(400, { error: 'A valid local account backup is required.' });
        }
        const entries = Object.values(accounts);
        if (entries.length === 0 || entries.length > MAX_ACCOUNTS_PER_IMPORT) {
            return response(400, { error: `Import between 1 and ${MAX_ACCOUNTS_PER_IMPORT} accounts.` });
        }

        let prepared;
        try {
            prepared = entries.map((rawAccount) => {
                const account = sanitizeAccount(rawAccount);
                const email = normalizeEmail(account.contact);
                const recordId = email
                    ? createRecordId(email, account.studentId)
                    : createRecordId(`local-${account.studentId}@local.invalid`, account.studentId);
                return { account, recordId };
            });
            if (new Set(prepared.map(({ recordId }) => recordId)).size !== prepared.length) {
                throw new TypeError('The import contains duplicate account identities.');
            }
        } catch (error) {
            return response(400, { error: error.message });
        }

        const updatedAt = new Date().toISOString();
        let nextIndex = 0;
        let importedAccounts = 0;
        let failure;
        async function importWorker() {
            while (!failure) {
                const index = nextIndex++;
                if (index >= prepared.length) return;
                const { account, recordId } = prepared[index];
                try {
                    const metadata = buildMetadata(account, recordId, updatedAt, 'owner-import');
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
                    importedAccounts++;
                } catch (error) {
                    failure = error;
                }
            }
        }
        await Promise.all(Array.from({ length: Math.min(10, prepared.length) }, importWorker));
        if (failure) {
            console.error(JSON.stringify({
                event: 'owner_import_failure',
                requestId: event.requestContext && event.requestContext.requestId,
                importedAccounts,
                errorName: failure.name || 'Error'
            }));
            return response(500, {
                error: `Import interrompu après ${importedAccounts} compte(s). Relancez l’import pour compléter les données.`
            });
        }
        return response(200, {
            importedAccounts,
            importedAt: updatedAt
        });
    }

    return async function handler(event) {
        const claims = getClaims(event);
        const ownerEmail = normalizeEmail(env.OWNER_EMAIL);
        if (claims.token_use !== 'id'
            || (claims.email_verified !== true && claims.email_verified !== 'true')
            || normalizeEmail(claims.email) !== ownerEmail) {
            return response(403, { error: 'Owner access is required.' });
        }

        const method = event.requestContext && event.requestContext.http && event.requestContext.http.method;
        const path = event.rawPath || '';
        try {
            if (method === 'POST' && path === '/owner/import-local') {
                return await importLocalData(event);
            }
            if (method === 'GET' && path === '/owner/summary') {
                const records = await readAllRecords();
                const balanceByCurrency = {};
                const transactionsByType = {};
                const transactionsByDay = {};
                const summary = records.reduce((result, record) => {
                    result.accounts++;
                    result.entries += Number(record.entryCount) || 0;
                    result.pendingSync += Number(record.pendingSyncCount) || 0;
                    if (record.verificationStatus === 'verifie') result.verifiedAccounts++;
                    if (record.isSynced) result.syncedAccounts++;
                    const currency = record.currency === 'CDF' ? 'CDF' : 'USD';
                    balanceByCurrency[currency] = (balanceByCurrency[currency] || 0) + finiteNumber(record.balance);
                    for (const [type, count] of Object.entries(record.transactionsByType || {})) {
                        const typeKey = Object.prototype.hasOwnProperty.call(transactionsByType, type)
                            || Object.keys(transactionsByType).length < 30
                            ? type
                            : 'autre';
                        transactionsByType[typeKey] = (transactionsByType[typeKey] || 0) + finiteNumber(count);
                    }
                    for (const [day, count] of Object.entries(record.transactionsByDay || {})) {
                        transactionsByDay[day] = (transactionsByDay[day] || 0) + finiteNumber(count);
                    }
                    return result;
                }, { accounts: 0, entries: 0, pendingSync: 0, verifiedAccounts: 0, syncedAccounts: 0 });
                return response(200, {
                    ...summary,
                    balanceByCurrency,
                    transactionsByType,
                    transactionsByDay,
                    lastUpdated: records.reduce((latest, item) => item.updatedAt > latest ? item.updatedAt : latest, '')
                });
            }
            if (method === 'GET' && path === '/owner/students') {
                const requestedLimit = Number(event.queryStringParameters && event.queryStringParameters.limit);
                const limit = Number.isFinite(requestedLimit) ? Math.min(100, Math.max(1, Math.floor(requestedLimit))) : 50;
                const cursor = decodeCursor(event.queryStringParameters && event.queryStringParameters.cursor);
                if (event.queryStringParameters && event.queryStringParameters.cursor && !cursor) {
                    return response(400, { error: 'Invalid page cursor.' });
                }
                const result = await ddb.send(new QueryCommand({
                    TableName: env.STUDENTS_TABLE,
                    IndexName: 'ByUpdateTime',
                    KeyConditionExpression: 'allUsers = :all',
                    ExpressionAttributeValues: { ':all': 'ALL' },
                    Limit: limit,
                    ScanIndexForward: false,
                    ExclusiveStartKey: cursor
                }));
                return response(200, {
                    students: (result.Items || []).map(({ s3Key, ...student }) => student),
                    nextCursor: encodeCursor(result.LastEvaluatedKey)
                });
            }
            const detailMatch = method === 'GET' && path.match(/^\/owner\/students\/([a-f0-9]{64})$/);
            if (detailMatch) {
                const recordId = detailMatch[1];
                const item = await ddb.send(new GetCommand({
                    TableName: env.STUDENTS_TABLE,
                    Key: { recordId }
                }));
                if (!item.Item) return response(404, { error: 'Student record not found.' });
                if (item.Item.s3Key !== `accounts/${recordId}/snapshot.json`) {
                    throw new Error('Student snapshot key does not match its record identifier.');
                }
                const object = await s3.send(new GetObjectCommand({
                    Bucket: env.DATA_BUCKET,
                    Key: item.Item.s3Key
                }));
                const snapshot = await object.Body.transformToString();
                return response(200, { student: JSON.parse(snapshot) });
            }
            const deleteMatch = method === 'DELETE' && path.match(/^\/owner\/students\/([a-f0-9]{64})$/);
            if (deleteMatch) {
                const recordId = deleteMatch[1];
                const item = await ddb.send(new GetCommand({
                    TableName: env.STUDENTS_TABLE,
                    Key: { recordId }
                }));
                if (!item.Item) return response(404, { error: 'Student record not found.' });
                const expectedKey = `accounts/${recordId}/snapshot.json`;
                if (item.Item.s3Key !== expectedKey) {
                    throw new Error('Student snapshot key does not match its record identifier.');
                }
                await purgeObjectVersions(s3, env.DATA_BUCKET, expectedKey, {
                    DeleteObjectsCommand,
                    ListObjectVersionsCommand
                });
                await ddb.send(new DeleteCommand({
                    TableName: env.STUDENTS_TABLE,
                    Key: { recordId }
                }));
                return response(200, { deleted: true });
            }
            return response(404, { error: 'Route not found.' });
        } catch (error) {
            console.error(JSON.stringify({
                event: 'owner_api_failure',
                requestId: event.requestContext && event.requestContext.requestId,
                route: path,
                errorName: error.name || 'Error'
            }));
            return response(500, { error: 'The owner service could not complete the request.' });
        }
    };
}

module.exports = { createOwnerHandler };
