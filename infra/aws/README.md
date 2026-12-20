# AWS secure hosting and owner console

This deployment is a starter for the static PWA, an owner-only command-center API, and verified student cloud sync. It does not create an owner password, deploy itself, or upload local app data until the owner runs the deployment and explicitly imports or consents to sync.

## Security design

- The site bucket is private. CloudFront is the only reader, and HTTP is redirected to HTTPS.
- Owner sign-up is disabled. Cognito requires TOTP MFA, advanced threat protection, and a 14-character password. The owner API also checks the configured, verified owner email.
- Student sync uses a separate Cognito pool and requires a verified email that matches the local account contact.
- The student app uploads only after that account has opted in and the user clicks **Synchroniser**. Local PINs, password hashes, salts, and PIN hints are removed client-side and again on the API.
- The one-time owner import reads the current browser's local account database only after an explicit confirmation. Authentication secrets are excluded.
- API routes use Cognito JWT authorizers and API Gateway throttling. AWS WAF protects both Cognito user pools; account snapshots use private S3 storage, KMS encryption, S3 versioning, and DynamoDB point-in-time recovery.
- The command-center page is publicly reachable as a static page, but the data API requires the owner identity and MFA. Do not treat hiding a URL as access control.

Cloud sync is opt-in. A student must sign up through the hosted student login, verify an email, and use that same email as the account contact. Phone-only accounts can remain local until their contact is changed to a verified email. Only the active account is sent during student sync. Owner import can import all accounts stored in the owner's current browser.

## Prerequisites

- An AWS account with permission to create CloudFormation/SAM, Cognito, API Gateway, Lambda, S3, DynamoDB, KMS, CloudFront, WAF, and IAM resources.
- AWS CLI configured locally and AWS SAM CLI installed.
- A globally unique lowercase Cognito domain prefix.
- The owner's email address. It is an allowlist value, not a password or secret.

No AWS access keys, passwords, MFA codes, or tokens belong in this repository or in chat.

## Deploy from PowerShell

From the repository root, run:

```powershell
.\infra\aws\deploy.ps1 -OwnerEmail "owner@example.com" -AuthDomainPrefix "choose-a-unique-prefix"
```

The script runs `sam validate`, `sam build`, and `sam deploy`, writes the public (non-secret) runtime endpoints and client IDs to `runtime-config.json`, uploads only the app's static files, and invalidates CloudFront. The default region is `eu-west-1`; set `-Region` to another supported region if required. The chosen region must support all resources in the template. The `LocalDevOrigin` parameter is only for local testing; pass `-LocalDevOrigin ''` to omit the local callback and CORS origin.

After deployment, create exactly one owner in the **Owner user pool** shown by the script. Use the same verified email passed as `OwnerEmail`; send the invitation through Cognito, set the permanent password on the owner's device, and enroll an authenticator app. Do not create additional owner-pool users. Owner self-registration is disabled.

## Data flow

1. Owner signs into `command-center.html` through Cognito's hosted UI and completes required TOTP MFA.
2. The owner may choose **Importer les données de cet appareil**. This sends sanitized accounts from the same origin's `localStorage` to the encrypted AWS API. Password and PIN fields are not sent.
3. Each student separately opts in on their account page, then signs in through the hosted student UI and clicks **Synchroniser**. Only the active account is uploaded, and its verified email must match its account contact.
4. The owner API returns metadata and account details only after owner-pool JWT validation and the server-side email allowlist check.
5. From a student's details in the owner console, the owner can explicitly delete that cloud record and every S3 object version. The local browser data is not changed.

Changing the student consent checkbox stops future uploads but does not automatically delete an existing cloud copy. Students should contact the owner to request deletion. S3 noncurrent versions otherwise expire after 90 days. Review applicable privacy notices and obtain each student's informed consent before enabling cloud sync for real users.

## One-time local data reset

The current HomeWise release clears HomeWise-prefixed local/session storage and the `HomeWiseStorageDB` IndexedDB database once per browser origin. It runs when the app or command center is opened after the release; devices that never reopen the site cannot be cleared remotely. This reset is destructive and must not be repeated without a separate user-approved data migration/reset.

## Current limitation

The source repository contains no deployed AWS account or AWS CLI/SAM installation. This adds the infrastructure and integration code only. No cloud resources have been created and no real app data has been transmitted by this change. Deploy to a test stack and verify owner MFA, student email matching, import size limits, account deletion, and disaster recovery before production use.
