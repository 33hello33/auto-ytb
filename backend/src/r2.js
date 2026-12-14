import { S3Client, PutObjectCommand, GetObjectCommand, DeleteObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { config } from './config.js';

export function r2Client() {
  return new S3Client({
    region: config.r2.region,
    endpoint: `https://${config.r2.accountId}.r2.cloudflarestorage.com`,
    credentials: { accessKeyId: config.r2.accessKeyId, secretAccessKey: config.r2.secretAccessKey }
  });
}

export async function createUploadUrl(key, contentType) {
  return getSignedUrl(r2Client(), new PutObjectCommand({
    Bucket: config.r2.bucketName,
    Key: key,
    ContentType: contentType || 'application/octet-stream'
  }), { expiresIn: 900 });
}

export async function getObject(key) {
  return r2Client().send(new GetObjectCommand({ Bucket: config.r2.bucketName, Key: key }));
}

export async function deleteObject(key) {
  return r2Client().send(new DeleteObjectCommand({ Bucket: config.r2.bucketName, Key: key }));
}
