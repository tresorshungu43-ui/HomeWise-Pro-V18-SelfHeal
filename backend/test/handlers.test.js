'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createOwnerHandler } = require('../src/owner-handler');
const { createStudentHandler } = require('../src/student-handler');

function command(name) {
    return class {
        constructor(input) {
            this.name = name;
            this.input = input;
        }
    };
}

function event({ claims, method, path, body }) {
    return {
        body,
        requestContext: {
            authorizer: { jwt: { claims } },
            http: { method },
            requestId: 'test-request'
        },
        rawPath: path
    };
}

test('owner summary accepts a verified boolean claim but rejects a different owner before data access', async () => {
    let queries = 0;
    const ddb = {
        async send() {
            queries++;
            return {
                Items: [{
                    allUsers: 'ALL',
                    recordId: 'record-1',
                    balance: 42,
                    currency: 'CDF',
                    entryCount: 2,
                    transactionsByDay: { 1: 1, 2: 1 },
                    transactionsByType: { depense: 2 },
                    updatedAt: '2026-01-01T00:00:00.000Z'
                }]
            };
        }
    };
    const handler = createOwnerHandler({
        ddb,
        s3: {},
        commands: {
            DeleteCommand: command('delete'),
            DeleteObjectsCommand: command('delete-objects'),
            GetCommand: command('get'),
            GetObjectCommand: command('get-object'),
            ListObjectVersionsCommand: command('list-versions'),
            PutCommand: command('put'),
            QueryCommand: command('query'),
            PutObjectCommand: command('put-object')
        },
        env: { OWNER_EMAIL: 'owner@example.com', STUDENTS_TABLE: 'students' }
    });

    const denied = await handler(event({
        claims: { token_use: 'id', email_verified: true, email: 'other@example.com' },
        method: 'GET',
        path: '/owner/summary'
    }));
    assert.equal(denied.statusCode, 403);
    assert.equal(queries, 0);

    const allowed = await handler(event({
        claims: { token_use: 'id', email_verified: true, email: 'OWNER@example.com' },
        method: 'GET',
        path: '/owner/summary'
    }));
    assert.equal(allowed.statusCode, 200);
    const summary = JSON.parse(allowed.body);
    assert.equal(summary.accounts, 1);
    assert.deepEqual(summary.transactionsByType, { depense: 2 });
    assert.deepEqual(summary.transactionsByDay, { 1: 1, 2: 1 });
});

test('owner can purge all snapshot versions and remove the index record', async () => {
    const recordId = 'a'.repeat(64);
    const key = `accounts/${recordId}/snapshot.json`;
    const ddbCalls = [];
    const s3Calls = [];
    const ddb = {
        async send(request) {
            ddbCalls.push(request);
            if (request.name === 'get') return { Item: { recordId, s3Key: key } };
            return {};
        }
    };
    const s3 = {
        async send(request) {
            s3Calls.push(request);
            if (request.name === 'list-versions') {
                return { Versions: [{ Key: key, VersionId: 'v1' }], IsTruncated: false };
            }
            return {};
        }
    };
    const handler = createOwnerHandler({
        ddb,
        s3,
        commands: {
            DeleteCommand: command('delete'),
            DeleteObjectsCommand: command('delete-objects'),
            GetCommand: command('get'),
            GetObjectCommand: command('get-object'),
            ListObjectVersionsCommand: command('list-versions'),
            PutCommand: command('put'),
            QueryCommand: command('query'),
            PutObjectCommand: command('put-object')
        },
        env: { OWNER_EMAIL: 'owner@example.com', STUDENTS_TABLE: 'students', DATA_BUCKET: 'data' }
    });

    const result = await handler(event({
        claims: { token_use: 'id', email_verified: true, email: 'owner@example.com' },
        method: 'DELETE',
        path: `/owner/students/${recordId}`
    }));

    assert.equal(result.statusCode, 200);
    assert.equal(JSON.parse(result.body).deleted, true);
    assert.deepEqual(s3Calls.map((request) => request.name), ['list-versions', 'delete-objects']);
    assert.deepEqual(ddbCalls.map((request) => request.name), ['get', 'delete']);
    assert.deepEqual(s3Calls[1].input.Delete.Objects, [{ Key: key, VersionId: 'v1' }]);
});

test('student sync requires verified email and explicit consent', async () => {
    let writes = 0;
    const handler = createStudentHandler({
        ddb: { async send() { writes++; } },
        s3: { async send() { writes++; } },
        commands: { PutCommand: command('put'), PutObjectCommand: command('put-object') },
        env: { DATA_BUCKET: 'data', DATA_KMS_KEY_ARN: 'key', STUDENTS_TABLE: 'students' }
    });
    const account = {
        studentId: 'student-1',
        contact: 'student@example.com',
        entries: [],
        authSalt: 'local-salt',
        passwordHash: 'local-password',
        pinHash: 'local-pin'
    };

    const unverified = await handler(event({
        claims: { token_use: 'id', email_verified: false, email: 'student@example.com' },
        method: 'POST',
        path: '/student/sync',
        body: JSON.stringify({ account, consentAccepted: true })
    }));
    assert.equal(unverified.statusCode, 403);

    const noConsent = await handler(event({
        claims: { token_use: 'id', email_verified: true, email: 'student@example.com' },
        method: 'POST',
        path: '/student/sync',
        body: JSON.stringify({ account })
    }));
    assert.equal(noConsent.statusCode, 400);
    assert.equal(writes, 0);

    const accepted = await handler(event({
        claims: { token_use: 'id', email_verified: true, email: 'student@example.com' },
        method: 'POST',
        path: '/student/sync',
        body: JSON.stringify({ account, consentAccepted: true })
    }));
    assert.equal(accepted.statusCode, 200);
    assert.equal(writes, 2);
});
