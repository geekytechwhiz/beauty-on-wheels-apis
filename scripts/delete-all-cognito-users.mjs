#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { STSClient, GetCallerIdentityCommand } from '@aws-sdk/client-sts';
import {
  CognitoIdentityProviderClient,
  DescribeUserPoolCommand,
  ListUsersCommand,
  AdminDeleteUserCommand,
} from '@aws-sdk/client-cognito-identity-provider';

const REGION = 'ap-south-1';
const ACCOUNT_ID = '338460632523';
const POOL_ID = 'ap-south-1_yA23QvbVx';
const POOL_NAME = 'nvdev-bw-identity-users';
const CONFIRMATION = `DELETE ALL USERS ${POOL_ID}`;

const usage = `Delete all users, including admins, from Cognito pool ${POOL_NAME} (${POOL_ID}).
The user pool itself and related DynamoDB records are preserved.

Preview (default):
  node scripts/delete-all-cognito-users.mjs

Delete:
  node scripts/delete-all-cognito-users.mjs --apply --confirm "${CONFIRMATION}"

Uses the default AWS credential chain. Set AWS_PROFILE to choose a profile.
`;

function describeError(error) {
  return error?.name ? `${error.name}: ${error.message ?? ''}` : String(error);
}

async function listUsers(cognito) {
  const users = new Map();
  const seenTokens = new Set();
  let token;
  do {
    const page = await cognito.send(new ListUsersCommand({
      UserPoolId: POOL_ID,
      Limit: 60,
      PaginationToken: token,
    }));
    for (const user of page.Users ?? []) {
      if (!user.Username) throw new Error('Cognito returned a user without a username.');
      users.set(user.Username, user);
    }
    token = page.PaginationToken;
    if (token) {
      if (seenTokens.has(token)) throw new Error('Cognito returned a repeated pagination token.');
      seenTokens.add(token);
    }
  } while (token);
  return users;
}

async function deleteUser(cognito, username) {
  for (let attempt = 0; ; attempt++) {
    try {
      await cognito.send(new AdminDeleteUserCommand({ UserPoolId: POOL_ID, Username: username }));
      return 'deleted';
    } catch (error) {
      if (error.name === 'UserNotFoundException') return 'alreadyDeleted';
      const retryable = [
        'TooManyRequestsException',
        'ThrottlingException',
        'InternalErrorException',
        'InternalServerError',
      ].includes(error.name);
      if (!retryable || attempt >= 5) throw error;
      await delay(500 * 2 ** attempt + Math.floor(Math.random() * 250));
    }
  }
}

async function main() {
  const { values } = parseArgs({
    options: {
      apply: { type: 'boolean', default: false },
      confirm: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
    strict: true,
    allowPositionals: false,
  });
  if (values.help) {
    console.log(usage);
    return;
  }
  if (values.apply && values.confirm !== CONFIRMATION) {
    throw new Error(`Deletion requires --apply --confirm "${CONFIRMATION}".`);
  }
  if (!values.apply && values.confirm !== undefined) {
    throw new Error('--confirm must be used together with --apply.');
  }

  const config = { region: REGION, maxAttempts: 5, retryMode: 'adaptive' };
  const sts = new STSClient(config);
  const cognito = new CognitoIdentityProviderClient(config);
  try {
    const identity = await sts.send(new GetCallerIdentityCommand({}));
    if (identity.Account !== ACCOUNT_ID) {
      throw new Error(`AWS account mismatch: expected ${ACCOUNT_ID}, got ${identity.Account ?? 'unknown'}.`);
    }

    const { UserPool: pool } = await cognito.send(new DescribeUserPoolCommand({ UserPoolId: POOL_ID }));
    if (pool?.Id !== POOL_ID || pool?.Name !== POOL_NAME ||
        pool?.Arn !== `arn:aws:cognito-idp:${REGION}:${ACCOUNT_ID}:userpool/${POOL_ID}`) {
      throw new Error(`User pool mismatch: expected ${POOL_NAME} (${POOL_ID}); got ${pool?.Name ?? 'unknown'} (${pool?.Id ?? 'unknown'}).`);
    }

    console.log(`AWS account: ${identity.Account}`);
    console.log(`Region:      ${REGION}`);
    console.log(`User pool:   ${POOL_NAME} (${POOL_ID})`);

    // Collect every page before deleting so pagination is not affected by deletions.
    const users = await listUsers(cognito);
    console.log(`Found ${users.size} users.`);
    for (const user of users.values()) {
      const attributes = Object.fromEntries((user.Attributes ?? []).map(({ Name, Value }) => [Name, Value]));
      console.log(JSON.stringify({
        username: user.Username,
        status: user.UserStatus,
        phoneNumber: attributes.phone_number,
        email: attributes.email,
      }));
    }

    if (!values.apply) {
      console.log(`\nDry run only. No users were deleted.\nTo delete all users, run:\n  node scripts/delete-all-cognito-users.mjs --apply --confirm "${CONFIRMATION}"`);
      return;
    }
    if (users.size === 0) {
      console.log('The user pool is already empty.');
      return;
    }

    let deleted = 0;
    let alreadyDeleted = 0;
    let failed = 0;
    for (const username of users.keys()) {
      try {
        const result = await deleteUser(cognito, username);
        if (result === 'deleted') {
          deleted++;
          console.log(`Deleted: ${username}`);
        } else {
          alreadyDeleted++;
          console.log(`Already deleted: ${username}`);
        }
      } catch (error) {
        failed++;
        console.error(`Failed to delete ${username}: ${describeError(error)}`);
        if (['AccessDeniedException', 'AccessDenied', 'UnrecognizedClientException',
          'ExpiredTokenException', 'CredentialsProviderError'].includes(error.name)) {
          console.error('Stopping because AWS credentials or permissions failed.');
          break;
        }
      }
    }

    console.log(`\nDeleted: ${deleted}; already deleted: ${alreadyDeleted}; failed: ${failed}; unprocessed: ${users.size - deleted - alreadyDeleted - failed}.`);
    const remaining = await listUsers(cognito);
    console.log(`Remaining users in pool: ${remaining.size}.`);
    if (failed > 0 || remaining.size > 0) {
      console.error('The user pool is not empty or some deletions failed. Review the results and rerun the script.');
      process.exitCode = 1;
    }
  } finally {
    sts.destroy();
    cognito.destroy();
  }
}

main().catch((error) => {
  console.error(describeError(error));
  process.exitCode = 1;
});
