'use strict';

const { DynamoDBClient } = require('@aws-sdk/client-dynamodb');
const { S3Client, PutObjectCommand } = require('@aws-sdk/client-s3');
const { DynamoDBDocumentClient, PutCommand } = require('@aws-sdk/lib-dynamodb');
const { createStudentHandler } = require('./student-handler');

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const s3 = new S3Client({});

exports.handler = createStudentHandler({
    ddb,
    s3,
    commands: { PutCommand, PutObjectCommand },
    env: process.env
});
