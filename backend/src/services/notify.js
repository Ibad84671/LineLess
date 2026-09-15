// Notification worker: consumes queue events from SQS and delivers email
// (SES) / SMS (SNS) asynchronously.
//
// Delivery is at-least-once. DynamoDB records the notification state so SQS
// redelivery does not spam already-sent messages, while failed deliveries stay
// retryable instead of being permanently suppressed by a pre-send log entry.
// A short processing lease also prevents ordinary concurrent deliveries of the
// same event. A crash after a provider accepts a message but before the SENT
// write can still produce a duplicate; that is an inherent limitation without
// an end-to-end provider idempotency key.

import { SESv2Client, SendEmailCommand } from '@aws-sdk/client-sesv2';
import { SNSClient, PublishCommand } from '@aws-sdk/client-sns';
import { db } from '../shared/dynamo.js';
import { keys } from '../shared/keys.js';
import { env } from '../shared/env.js';
import { sanitizeText } from '../shared/validate.js';
import { logger } from '../shared/logger.js';

let sesClient = null;
let snsClient = null;

const SUBJECTS = {
  QUEUE_JOINED: 'You are in the queue',
  TURN_APPROACHING: 'Almost your turn',
  NEXT_CALLED: 'It is your turn',
  QUEUE_CLOSED: 'Queue closed',
};

const PROCESSING_LEASE_S = 5 * 60;
const NOTIFICATION_TTL_S = 30 * 86400;

function emailBody(type, d) {
  const queue = sanitizeText(d.queueName ?? 'the queue', 100);
  const ticket = sanitizeText(d.display ?? '', 12);
  switch (type) {
    case 'QUEUE_JOINED':
      return `You joined ${queue}. Your number is ${ticket}. Keep this page open to see live updates.`;
    case 'TURN_APPROACHING':
      return `Heads up: you are almost up at ${queue}. Your number ${ticket} is next in line. Please head over now.`;
    case 'NEXT_CALLED':
      return `It is your turn at ${queue}. Your number ${ticket} is being called. Please go to the counter now.`;
    case 'QUEUE_CLOSED':
      return `${queue} has closed before your number ${ticket} was called. We apologize for the inconvenience.`;
    default:
      return `Update for ${queue}: your number ${ticket}.`;
  }
}

function isConditionalFailure(err) {
  return err?.name === 'TransactionCanceledException' || err?.name === 'ConditionalCheckFailedException';
}

/**
 * Claims one notification delivery. Returns false when another worker owns
 * a fresh processing lease or the notification has already been sent.
 */
async function claimNotification(store, orgId, eventId, type, queueId) {
  const ts = Math.floor(Date.now() / 1000);
  const key = keys.notificationLog(orgId, eventId);
  const item = {
    PK: key.PK,
    SK: key.SK,
    entityType: 'Notification',
    eventId,
    type,
    queueId,
    status: 'PROCESSING',
    leaseUntil: ts + PROCESSING_LEASE_S,
    createdAt: new Date(ts * 1000).toISOString(),
    expiresAt: ts + NOTIFICATION_TTL_S,
  };

  try {
    await store.transactWrite([{
      Put: {
        Item: item,
        ConditionExpression: 'attribute_not_exists(PK)',
      },
    }]);
    return true;
  } catch (err) {
    if (!isConditionalFailure(err)) throw err;
  }

  const existing = await store.get(key);
  if (!existing || existing.status === 'SENT' || existing.status === 'SKIPPED') return false;
  if (existing.status === 'PROCESSING' && Number(existing.leaseUntil) > ts) return false;

  try {
    await store.update({
      Key: key,
      UpdateExpression: 'SET #status = :processing, leaseUntil = :leaseUntil, updatedAt = :updatedAt',
      ConditionExpression: '(#status = :pending OR #status = :processing) AND (attribute_not_exists(leaseUntil) OR leaseUntil <= :now)',
      ExpressionAttributeNames: { '#status': 'status' },
      ExpressionAttributeValues: {
        ':processing': 'PROCESSING',
        ':pending': 'PENDING',
        ':leaseUntil': ts + PROCESSING_LEASE_S,
        ':updatedAt': new Date(ts * 1000).toISOString(),
        ':now': ts,
      },
    });
    return true;
  } catch (err) {
    if (isConditionalFailure(err)) return false;
    throw err;
  }
}

async function markNotification(store, orgId, eventId, status, extra = {}) {
  await store.update({
    Key: keys.notificationLog(orgId, eventId),
    UpdateExpression: 'SET #status = :status, updatedAt = :now, leaseUntil = :zero',
    ExpressionAttributeNames: { '#status': 'status' },
    ExpressionAttributeValues: {
      ':status': status,
      ':now': new Date().toISOString(),
      ':zero': 0,
      ...extra,
    },
  });
}

/**
 * Processes one notification request. Returns true when handled (sent or
 * intentionally skipped), false to signal the record should be retried.
 */
export async function processNotification(event, { store = db() } = {}) {
  const type = event['detail-type'];
  const d = event.detail ?? {};
  const eventId = event.id;
  const orgId = d.orgId;
  if (!eventId || !orgId || !d.queueId) {
    logger.warn('Malformed notification event ignored', { type: type ?? null });
    return true;
  }

  // QUEUE_CLOSED is a fan-out notification: every still-waiting customer
  // gets a cancellation notice (each individually idempotent).
  if (type === 'QUEUE_CLOSED') {
    return notifyQueueClosed(store, event);
  }

  if (!await claimNotification(store, orgId, eventId, type, d.queueId)) return true;

  const entry = await store.get({
    PK: `Q#${d.queueId}`,
    SK: `ENTRY#${String(d.ticket ?? '').padStart(Number(d.padWidth ?? 3), '0')}`,
  }).catch(() => null);

  const contact = await resolveContact(store, d.token, entry);

  if (!contact.email && !contact.phone) {
    await markNotification(store, orgId, eventId, 'SKIPPED');
    logger.info('No contact info for customer; notification skipped', { type });
    return true;
  }

  const delivered = await deliver(type, d, contact);
  if (!delivered) {
    await markNotification(store, orgId, eventId, 'PENDING');
    throw new Error(`Notification delivery failed for ${type}`);
  }

  await markNotification(store, orgId, eventId, 'SENT');
  return true;
}

async function notifyQueueClosed(store, event) {
  const d = event.detail ?? {};
  const entries = await queryAll(store, {
    KeyConditionExpression: 'PK = :p',
    FilterExpression: '#st = :w',
    ExpressionAttributeNames: { '#st': 'state' },
    ExpressionAttributeValues: { ':p': `Q#${d.queueId}`, ':w': 'WAITING' },
  });

  for (const entry of entries) {
    const perCustomerId = `${event.id}:${entry.ticket}`;
    if (!await claimNotification(store, d.orgId, perCustomerId, 'QUEUE_CLOSED', d.queueId)) continue;

    const contact = await resolveContact(store, entry.token, entry);
    if (!contact.email && !contact.phone) {
      await markNotification(store, d.orgId, perCustomerId, 'SKIPPED');
      continue;
    }

    const delivered = await deliver('QUEUE_CLOSED', { ...d, display: entry.display }, contact);
    if (!delivered) {
      await markNotification(store, d.orgId, perCustomerId, 'PENDING');
      throw new Error(`Notification delivery failed for QUEUE_CLOSED ticket ${entry.ticket}`);
    }
    await markNotification(store, d.orgId, perCustomerId, 'SENT');
  }
  return true;
}

async function queryAll(store, args) {
  const items = [];
  let cursor;
  do {
    const res = await store.query({ ...args, ...(cursor ? { ExclusiveStartKey: cursor } : {}) });
    items.push(...res.items);
    cursor = res.nextCursor;
  } while (cursor);
  return items;
}

async function deliver(type, d, contact) {
  const body = emailBody(type, d);
  let sent = false;
  let configured = false;

  if (contact.email && env.senderEmail) {
    configured = true;
    if (!sesClient) sesClient = new SESv2Client({ region: env.region });
    try {
      await sesClient.send(new SendEmailCommand({
        FromEmailAddress: env.senderEmail,
        Destination: { ToAddresses: [contact.email] },
        Content: {
          Simple: {
            Subject: { Data: `LineLess — ${SUBJECTS[type] ?? 'Queue update'}` },
            Body: { Text: { Data: body } },
          },
        },
      }));
      sent = true;
    } catch (err) {
      logger.error('SES send failed', { type, error: err.name });
    }
  }

  if (contact.phone && env.smsTopicArn) {
    configured = true;
    if (!snsClient) snsClient = new SNSClient({ region: env.region });
    try {
      await snsClient.send(new PublishCommand({
        TopicArn: env.smsTopicArn,
        Message: body,
        MessageAttributes: {
          SMSType: { DataType: 'String', StringValue: 'Transactional' },
        },
      }));
      sent = true;
    } catch (err) {
      logger.error('SNS send failed', { type, error: err.name });
    }
  }

  if (!sent) {
    if (!configured) {
      logger.info('Notification skipped because no delivery channel is configured', { type });
      return true;
    }
    logger.warn('Notification delivery failed; leaving event retryable', { type });
  }

  return sent;
}

async function resolveContact(store, token, entry) {
  const contact = { email: null, phone: null };
  if (entry?.email) contact.email = entry.email;
  if (entry?.phone) contact.phone = entry.phone;
  if ((!contact.email && !contact.phone) && token) {
    const profile = await store.get(keys.customerProfile(token)).catch(() => null);
    if (profile?.email) contact.email = profile.email;
    if (profile?.phone) contact.phone = profile.phone;
  }
  return contact;
}

/** SQS batch entrypoint helper: returns messageIds that must be retried. */
export function failedBatchItemIds(records, results) {
  return records.filter((_, i) => results[i] === false).map((r) => r.messageId);
}
