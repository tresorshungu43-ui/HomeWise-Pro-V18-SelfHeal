'use strict';

const { DynamoDBClient } = require('@aws-sdk/client-dynamodb');
const {
    DeleteObjectsCommand,
    GetObjectCommand,
    ListObjectVersionsCommand,
    PutObjectCommand,
    S3Client
} = require('@aws-sdk/client-s3');
const { DynamoDBDocumentClient, DeleteCommand, GetCommand, PutCommand, QueryCommand } = require('@aws-sdk/lib-dynamodb');
const { createOwnerHandler } = require('./owner-handler');

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const s3 = new S3Client({});

exports.handler = createOwnerHandler({
    ddb,
    s3,
    commands: {
        DeleteCommand,
        DeleteObjectsCommand,
        GetCommand,
        GetObjectCommand,
        ListObjectVersionsCommand,
        PutCommand,
        QueryCommand,
        PutObjectCommand
    },
    env: process.env
});
