# Demo 01: AWS CLI Authentication — Architecture, Configuration & ECR Login

## Overview

Before you can run a single AWS CLI command, push a container image, or
launch an ECS task, you need to understand how the AWS CLI authenticates
— how it finds your identity, proves it to AWS, and how that identity
maps to permissions.

**Real-world scenario:**
You have just been handed a new AWS account for the *FinEdge* fintech platform.
Your first task: set up your local machine, configure the AWS CLI, understand
the full authentication stack, and prove you can authenticate Docker to ECR —
the very first action every developer on the team must complete before any
container work begins.

**What this demo covers:**

- The AWS CLI authentication architecture — identity, credentials, authorisation as three separate layers
- The credential chain — all 6 priority levels and when each is used
- Bootstrap — how to go from a brand new AWS account to a working CLI (root user → IAM admin → named profile)
- Scenario 1: IAM User on a local machine — create, configure, authenticate to ECR
- Scenario 2: IAM Role on an EC2 instance — IMDS, Instance Profile, why no config files are needed
- Scenario 3: Assuming a role locally — the two-way permission requirement, dev vs prod access pattern
- Scenario 4: IAM Role inside an ECS container — ECS Agent credential injection, Priority 6
- `aws ecr get-login-password` internals — SigV4, token scope, correct syntax
- `docker login` internals — Unix socket, Basic auth, `~/.docker/config.json`
- Config files — `~/.aws/credentials` and `~/.aws/config` built up step by step from empty
- Common errors and the fixes — including the quoting trap and the two-way role assumption failure

> **This demo has no AWS resources to create and no cleanup required.**
> All concepts are demonstrated through CLI commands and configuration files
> on your local machine. The IAM user and role created here are reused in
> Demo 02 (ECR) and carried forward into the ECS demos.


> **What this guide covers:**
> Every step from installing the AWS CLI to authenticating Docker to ECR —
> including how AWS finds your credentials, how IAM identities (users and roles)
> work, how EC2 and ECS get credentials automatically without config files,
> and exactly what happens when you run `aws ecr get-login-password | docker login`.
>
> This is not an ECR-only guide. ECR login is the practical goal — but to
> authenticate to ECR reliably across local machines, EC2 instances, and
> ECS containers, you need to understand the full AWS CLI authentication
> stack. That is what this document teaches.

---

## Connection to Demo 02

In Demo 02 you create these resources:

| Resource | Name | Role in authentication |
|---|---|---|
| ECR repository | `finedge/ledger-api` | The registry you authenticate to |
| IAM policy | `FinEdgeECRPushPolicy` | Grants push/pull permissions |
| IAM group | `finedge-developers` | Developers are added to this group |

The authentication command in Demo 02 Step 4:
```bash
aws ecr get-login-password --region "$AWS_REGION" \
  | docker login --username AWS --password-stdin "$ECR_REGISTRY"
```
works because:
1. Your local machine has credentials configured for an IAM identity
2. That identity has `ecr:GetAuthorizationToken` permission (via `FinEdgeECRPushPolicy`)
3. `get-login-password` uses those credentials to fetch a 12-hour ECR token
4. `docker login` stores the token so subsequent `docker push` commands work without
   re-authenticating

This guide explains every part of that flow end to end.

---

## Table of Contents

0. [Bootstrap — First-Time AWS Account Setup](#0-bootstrap--first-time-aws-account-setup)
1. [Prerequisites — Tools and Verification](#1-prerequisites--tools-and-verification)
2. [AWS CLI Authentication Architecture](#2-aws-cli-authentication-architecture)
3. [The Credential Chain — How AWS CLI Finds Your Identity](#3-the-credential-chain--how-aws-cli-finds-your-identity)
4. [The AWS Config Files — Structure and Progressive Configuration](#4-the-aws-config-files--structure-and-progressive-configuration)
5. [Scenario 1 — IAM User on a Local Machine (Priority 2)](#5-scenario-1--iam-user-on-a-local-machine-priority-2)
6. [Scenario 2 — IAM Role on an EC2 Instance via IMDS (Priority 5)](#6-scenario-2--iam-role-on-an-ec2-instance-via-imds-priority-5)
7. [Scenario 3 — Assuming a Role Locally via Profile Chaining (Priority 3)](#7-scenario-3--assuming-a-role-locally-via-profile-chaining-priority-3)
   - [7.1 How Role Assumption Works Locally (with permission design)](#71-how-role-assumption-works-locally)
   - [7.2 The Two-Way Permission Requirement](#72-the-two-way-permission-requirement-for-role-assumption)
   - [7.3 Create Dev-Only Policy for ecr-demo-user](#73-step-1--create-the-dev-only-policy-for-ecr-demo-user)
   - [7.4 Create the Prod Role with Prod-Only Policy](#74-step-2--create-the-prod-role-with-prod-only-policy)
   - [7.5 Grant User Permission to Assume ECRProdRole](#75-step-3--grant-ecr-demo-user-permission-to-assume-ecrprodrole)
   - [7.6 Add ecr-prod Profile to Config](#76-step-4--add-the-ecr-prod-profile-to-config)
   - [7.7 Confirm Permission Boundary Works](#77-step-5--confirm-the-permission-boundary-works)
   - [7.8 Verify Role Assumption Works](#78-step-6--verify-role-assumption-works)
   - [7.9 Authenticate to Prod ECR Using Assumed Role](#79-step-7--authenticate-to-prod-ecr-using-the-assumed-role)
8. [Scenario 4 — IAM Role in an ECS Container (Priority 6)](#8-scenario-4--iam-role-in-an-ecs-container-priority-6)
9. [IAM User vs IAM Role — Decision Guide](#9-iam-user-vs-iam-role--decision-guide)
10. [Command Deep Dive — `aws ecr get-login-password`](#10-command-deep-dive--aws-ecr-get-login-password)
11. [Command Deep Dive — `docker login`](#11-command-deep-dive--docker-login)
12. [The Complete Authentication Pipeline](#12-the-complete-authentication-pipeline)
13. [Verification, Debugging and Useful Commands](#13-verification-debugging-and-useful-commands)
14. [Common Errors and Fixes](#14-common-errors-and-fixes)
15. [Lessons Learned](#15-lessons-learned)
16. [What's Deprecated — Do NOT Use](#16-whats-deprecated--do-not-use)

---

## 0. Bootstrap — First-Time AWS Account Setup

> **This section answers the critical question:**
> "If both config files start empty, how do I run any AWS CLI command at all?"
>
> The answer: the very first credential must come from the **AWS Console**,
> not the CLI. The CLI can only work after at least one credential has been
> configured. This section walks the complete bootstrap path — from a brand
> new AWS account to a working CLI with a least-privilege IAM admin user.

### 0.1 The Bootstrap Problem

```
The chicken-and-egg problem:
  ┌─────────────────────────────────────────────────────┐
  │  To run any AWS CLI command, you need credentials   │
  │  To get credentials via CLI, you need to run CLI    │
  │  → You must break this cycle from the AWS Console   │
  └─────────────────────────────────────────────────────┘

The correct bootstrap sequence:
  Step 1: Sign in to the AWS Console with your root user (email + password)
  Step 2: Create an IAM admin user in the Console (NOT root — NEVER use root)
  Step 3: Generate access keys for that admin user — IN the Console
  Step 4: Configure those keys in the CLI with aws configure
  Step 5: From this point forward — use the CLI for everything else
```

### 0.2 What Is the Root User?

```
Root user:
  · Created automatically when you open an AWS account
  · Authenticated with email address + password (not IAM)
  · Has unrestricted access to EVERYTHING in the account
  · Cannot be restricted by IAM policies
  · AWS strongly recommends: use root ONLY for these tasks:
      - Change account email or password
      - Enable IAM Identity Center (SSO)
      - Close the account
      - Restore access when all IAM admins are locked out
  · For all daily work — including CLI — use IAM users or roles

Root user ≠ IAM admin user
  Root:       email login, unlimited power, cannot be restricted
  IAM admin:  IAM login, AdministratorAccess policy, can be restricted
              This is what you create in Step 0.4 below
```

> **Never create access keys for the root user.** If root keys are leaked,
> the attacker has unrestricted, permanent access to your entire account
> with no way to limit them via IAM. AWS shows a warning if root keys exist.

### 0.3 Step 1 — Sign In to the Console as Root

1. Navigate to: [https://console.aws.amazon.com](https://console.aws.amazon.com)
2. Select **Root user**
3. Enter your account email address → click **Next**
4. Enter your root password → click **Sign in**

You are now in the AWS Console as the root user. This is the only time
you use the root account in this guide.

### 0.4 Step 2 — Create an IAM Admin User (Console)

**Navigate to:** AWS Console top search bar → type `IAM` → click **IAM**

**Create the user:**

1. Left sidebar → **Users** → **Create user** (top right)

| Field | Value | Why |
|---|---|---|
| User name | `admin` | Your personal admin identity — not used for automation |
| Provide user access to the console | ✅ Check this | Allows console login with this user |
| Console password | Custom → set a strong password | You will log in with this from now on |
| Users must create a new password | Uncheck | Skip for your own admin account |

2. Click **Next**

**Set permissions:**

| Field | Value | Why |
|---|---|---|
| Permissions options | **Attach policies directly** | Simplest for a single admin user |
| Policy | Search and select `AdministratorAccess` | Full access to all AWS services — for your admin user only |

3. Click **Next** → **Create user**

> **Why AdministratorAccess and not root?**
> `AdministratorAccess` grants full AWS access but still goes through IAM —
> it can be revoked, monitored via CloudTrail, and is restricted from a few
> root-only actions (like closing the account). Root bypasses all IAM controls.
> Always use the IAM admin user for daily work.

### 0.5 Step 3 — Generate Access Keys for the Admin User (Console)

The access keys are what the CLI uses to authenticate. You create them in
the Console for the first user — after this you can create keys for other
users via the CLI.

**Navigate to:** IAM → Users → click `admin` → **Security credentials** tab

Scroll to **Access keys** section → click **Create access key**

| Prompt | Value | Why |
|---|---|---|
| Use case | **Command Line Interface (CLI)** | Tells AWS you intend to use these keys in the CLI |
| Confirmation checkbox | ✅ Check "I understand..." | AWS warns about alternatives — acknowledge and proceed |
| Description tag | `admin-local-machine` | Identifies which machine this key is for |

Click **Create access key**

> **Critical — this is the only time you see the secret key.**
> The next page shows both the Access key ID and the Secret access key.
> You have two options:
> - Click **Download .csv file** → save it securely (password manager)
> - Copy both values immediately to your password manager
>
> If you close this page without saving, the secret key is gone forever.
> You would need to delete the key and create a new one.

**What you now have:**
```
Access key ID:     AKIAIOSFODNN7EXAMPLE     (starts with AKIA)
Secret access key: wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY
```

Click **Done**.

### 0.6 Step 4 — Configure the CLI with the Admin Keys

Switch to your terminal. The CLI config files do not exist yet.

```bash
# Verify the files do not exist yet
ls ~/.aws/
# ls: cannot access '~/.aws/': No such file or directory
# (or empty directory)
```

```bash
# Configure the default profile with your admin user keys
aws configure
```

CLI prompts:
```
AWS Access Key ID [None]:     AKIAIOSFODNN7EXAMPLE
AWS Secret Access Key [None]: wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY
Default region name [None]:   us-east-1
Default output format [None]: json
```

**State of `~/.aws/credentials` after this step:**
```ini
[default]
aws_access_key_id     = AKIAIOSFODNN7EXAMPLE
aws_secret_access_key = wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY
```

**State of `~/.aws/config` after this step:**
```ini
[default]
region = us-east-1
output = json
```

### 0.7 Step 5 — Verify the CLI Works

```bash
aws sts get-caller-identity
```

**Expected output:**
```json
{
  "UserId":  "AIDASAMPLEUSERID",
  "Account": "123456789012",
  "Arn":     "arn:aws:iam::123456789012:user/admin"
}
```

The CLI is now configured and working. All subsequent CLI commands in this
guide run with at least this `[default]` admin profile available.

### 0.8 Step 6 — Sign Out of Root, Sign In as Admin

```
Security best practice:
  After bootstrapping, NEVER use the root user again for daily work.

  1. Console: click your name (top right) → Sign out
  2. Navigate back to: https://console.aws.amazon.com
  3. Select: IAM user
  4. Account ID: 123456789012 (your account ID)
  5. IAM username: admin
  6. Password: the password you set in Step 0.4
  7. Sign in

  From this point: the root user account is used only for
  account-level emergencies. All daily console and CLI work
  uses the IAM admin user.
```

> **Enable MFA on root immediately after bootstrap.**
> Navigate to: Console → account name (top right) → Security credentials →
> Multi-factor authentication → Assign MFA device.
> Use a hardware MFA key or authenticator app. This prevents the most
> dangerous attack vector: root account compromise.

### 0.9 The Complete Bootstrap Flow

```
New AWS Account (root user only)
│
│  Step 0.3: Sign in to Console as root
│
▼
Console → IAM → Users → Create user: admin
  Policy: AdministratorAccess
│
│  Step 0.4: Admin user created (console login only)
│
▼
Console → IAM → Users → admin → Security credentials
  → Create access key → CLI use case
  → Access Key ID: AKIA...
  → Secret Access Key: wJalrX...
│
│  Step 0.5: Keys generated (shown once)
│
▼
Terminal: aws configure
  → ~/.aws/credentials [default] written
  → ~/.aws/config [default] written
│
│  Step 0.6: CLI authenticated
│
▼
aws sts get-caller-identity  ← confirms CLI works
│
│  Step 0.7: Bootstrap complete
│
▼
Sign out of root → sign in as IAM admin user
From here: all CLI commands run as the admin IAM user

All subsequent scenarios in this guide build on top of this foundation.
The [default] profile with admin keys is always available.
```

> **What happens to the [default] profile in later scenarios?**
> The `[default]` admin profile remains in your credentials file throughout
> this guide. Each scenario adds a new named profile on top of it.
> Named profiles (`--profile ecr-demo-user`, `--profile ecr-role`) are
> always preferred over the default for specific tasks — they follow
> least-privilege principles. The admin default is your fallback for
> creating and managing other IAM resources.

---

## 1. Prerequisites — Tools and Verification

### 1.1 AWS CLI v2

```bash
aws --version
```

**Expected output:**
```
aws-cli/2.34.x Python/3.13.x ...
```

> Version 2.x is required. Version 1.x does not support `get-login-password`.
> Install: [https://docs.aws.amazon.com/cli/latest/userguide/getting-started-install.html](https://docs.aws.amazon.com/cli/latest/userguide/getting-started-install.html)

### 1.2 Docker Engine

```bash
docker --version
docker info --format '{{.ServerVersion}}'
```

**Expected output:**
```
Docker version 28.x.x, build ...
28.x.x
```

> If `docker info` returns `Cannot connect to the Docker daemon`:
> ```bash
> sudo systemctl start docker    # Linux
> open -a Docker                 # macOS
> ```

### 1.3 jq (optional but recommended for token inspection)

```bash
jq --version
# Expected: jq-1.7.x
```

Install: `brew install jq` (macOS) or `sudo apt-get install jq` (Ubuntu)

---

## 2. AWS CLI Authentication Architecture

Before touching any config file or command, understand the three-layer
architecture that every AWS CLI call goes through:

```
┌──────────────────────────────────────────────────────────────────────┐
│  LAYER 1 — IDENTITY (Who are you?)                                   │
│                                                                      │
│  IAM User            IAM Role              Root account              │
│  · long-lived keys   · short-lived creds   · never use for CLI       │
│  · for humans        · for services/apps   · only for billing        │
│  · local machines    · EC2, ECS, Lambda                              │
└──────────────────────────────┬───────────────────────────────────────┘
                               │
┌──────────────────────────────▼───────────────────────────────────────┐
│  LAYER 2 — CREDENTIALS (How does the CLI prove your identity?)       │
│                                                                      │
│  Access Key ID       Secret Access Key      Session Token            │
│  AKIA...             wJalrX...              AQoXnyc...               │
│  (public, like user) (private, like password)(only for temp creds)  │
│                                                                      │
│  These are found via the CREDENTIAL CHAIN (Section 3)               │
│  The CLI never asks you to pass them as flags                        │
└──────────────────────────────┬───────────────────────────────────────┘
                               │
┌──────────────────────────────▼───────────────────────────────────────┐
│  LAYER 3 — AUTHORISATION (What are you allowed to do?)               │
│                                                                      │
│  IAM Policy attached to the identity                                 │
│                                                                      │
│  "Allow ecr:GetAuthorizationToken on *"                             │
│  "Allow ecr:PutImage on arn:.../finedge/*"                          │
│                                                                      │
│  Identity ≠ Permission                                               │
│  Having valid credentials does not mean you can call every API       │
│  The API call itself is rejected if the policy does not permit it   │
└──────────────────────────────────────────────────────────────────────┘
```

### How Every AWS CLI Call Is Signed

AWS uses **SigV4 (Signature Version 4)** — every API call is
cryptographically signed so AWS can verify it came from the claimed identity
and has not been tampered with in transit:

```
String to sign = HTTP method + canonical URL + headers + body hash
Signing key    = HMAC(HMAC(HMAC(HMAC("AWS4"+secret, date), region), service), "aws4_request")
Signature      = HMAC(signing_key, string_to_sign)

The resulting Authorization header on every CLI call:
Authorization: AWS4-HMAC-SHA256
  Credential=AKIAI44.../20260501/us-east-1/ecr/aws4_request,
  SignedHeaders=content-type;host;x-amz-date;x-amz-target,
  Signature=fe5f80f77d5fa3beca038a248ff027d0...
```

You never see this — the CLI builds and attaches it automatically on every call.

---

## 3. The Credential Chain — How AWS CLI Finds Your Identity

The AWS CLI checks credential sources in a fixed priority order and **stops
at the first one that provides valid credentials**. Understanding this order
prevents the most common authentication failures.

```
┌─────────────────────────────────────────────────────────────────────┐
│  Priority 1 — Environment Variables                                  │
│                                                                     │
│  AWS_ACCESS_KEY_ID=AKIA...                                          │
│  AWS_SECRET_ACCESS_KEY=wJalrX...                                    │
│  AWS_SESSION_TOKEN=AQoX...   (only for temporary/assumed-role creds)│
│                                                                     │
│  Best for: CI/CD pipelines — inject from a secrets manager          │
│  Risk: if printed to logs, credentials are exposed                   │
└─────────────────────────────────────────────────────────────────────┘
                               │ not found → try next
┌─────────────────────────────▼───────────────────────────────────────┐
│  Priority 2 — ~/.aws/credentials file                                │
│                                                                     │
│  Flat key=value file with named [profiles]                          │
│  Holds the actual secret key (only file that does)                  │
│                                                                     │
│  Best for: local developer machines with long-lived IAM user keys   │
│  Scenario 1 in this guide                                           │
└─────────────────────────────────────────────────────────────────────┘
                               │ not found → try next
┌─────────────────────────────▼───────────────────────────────────────┐
│  Priority 3 — ~/.aws/config file (role chaining / SSO)              │
│                                                                     │
│  When a profile specifies role_arn + source_profile:                │
│    CLI reads base keys from source_profile (Priority 2)             │
│    Calls STS:AssumeRole → gets short-lived temp credentials         │
│    Uses those temp credentials for the actual API call              │
│                                                                     │
│  Best for: assuming restricted roles locally; cross-account access  │
│  Scenario 3 in this guide                                           │
└─────────────────────────────────────────────────────────────────────┘
                               │ not found → try next
┌─────────────────────────────▼───────────────────────────────────────┐
│  Priority 4 — AWS SSO / IAM Identity Center                         │
│                                                                     │
│  Token cached at: ~/.aws/sso/cache/<hash>.json                      │
│  Activate with:   aws sso login --profile <name>                    │
│                                                                     │
│  Best for: enterprise accounts where SSO/Identity Center is enforced│
└─────────────────────────────────────────────────────────────────────┘
                               │ not found → try next
┌─────────────────────────────▼───────────────────────────────────────┐
│  Priority 5 — EC2 Instance Metadata Service (IMDS)                  │
│                                                                     │
│  Endpoint: http://169.254.169.254/latest/meta-data/iam/...          │
│  Used automatically when running ON an EC2 instance                 │
│  Role is attached to the instance → credentials auto-available      │
│  No config files needed                                             │
│                                                                     │
│  Best for: any workload running on EC2                              │
│  Scenario 2 in this guide                                           │
└─────────────────────────────────────────────────────────────────────┘
                               │ not found → try next
┌─────────────────────────────▼───────────────────────────────────────┐
│  Priority 6 — ECS Container Credential Provider                     │
│                                                                     │
│  Env var: AWS_CONTAINER_CREDENTIALS_RELATIVE_URI=/v2/credentials/.. │
│  Endpoint: http://169.254.170.2/v2/credentials/<uuid>               │
│  Injected automatically into every ECS task container by ECS agent  │
│  No config files needed                                             │
│                                                                     │
│  Best for: any workload running inside an ECS task container        │
│  Scenario 4 in this guide                                           │
└─────────────────────────────────────────────────────────────────────┘
```

> **The chain stops at the first hit.** If you have env vars set AND a
> credentials file, the env vars always win. This is a common source of
> confusion: you edited `~/.aws/credentials` but `AWS_ACCESS_KEY_ID` is
> still set in your shell — the file change has no effect.
>
> Always verify the active identity before any CLI operation:
> ```bash
> aws sts get-caller-identity
> ```

---

## 4. The AWS Config Files — Structure and Progressive Configuration

AWS CLI uses exactly **two files** in `~/.aws/`. This section starts with
empty files and builds them up step by step as the scenarios progress.

### 4.1 The Two Files and Their Roles

```
~/.aws/
├── credentials    ← holds secret keys ONLY (never share, never commit)
└── config         ← holds settings: region, output, role ARNs, SSO

File permissions:
  chmod 700 ~/.aws/             # directory: only you can list its contents
  chmod 600 ~/.aws/credentials  # file: only you can read/write
  chmod 600 ~/.aws/config       # file: only you can read/write
```

### 4.2 File Format Rules

**`~/.aws/credentials` format:**
```ini
[profile-name]
aws_access_key_id     = AKIA...
aws_secret_access_key = ...
```

- Each `[section]` is a profile
- `[default]` is the profile used when no `--profile` flag is given
- Only named profiles — no `profile ` prefix (unlike config file)

**`~/.aws/config` format:**
```ini
[default]
region = us-east-1
output = json

[profile named-profile]
region = us-east-1
```

- `[default]` has no prefix
- All other profiles use `[profile <name>]` — note the `profile ` prefix
- This asymmetry between the two files is a known AWS CLI quirk

**How the two files relate:**
```
~/.aws/credentials              ~/.aws/config
──────────────────              ─────────────
Holds secrets only              Holds settings only

[default]              ←──►     [default]
[ecr-demo-user]        ←──►     [profile ecr-demo-user]
(no entry for roles)   ←──►     [profile ecr-role]   ← no secret key here
```

### 4.3 Starting State — After Bootstrap (Section 0)

After completing the bootstrap in Section 0, both files already exist
with the `[default]` admin profile. This is the baseline from which
all scenarios in this guide build.

> **If the files do not yet exist**, complete Section 0 first —
> you cannot run any CLI command without at least one credential configured.

```bash
# Verify files exist with correct permissions
ls -la ~/.aws/
# drwx------   (directory: owner read/write/execute only)
# -rw-------   credentials
# -rw-------   config
```

**State of `~/.aws/credentials` after Section 0:**
```ini
[default]
aws_access_key_id     = AKIAIOSFODNN7EXAMPLE       <- your admin user keys
aws_secret_access_key = wJalrXUtnFEMI/K7MDENG/...
```

**State of `~/.aws/config` after Section 0:**
```ini
[default]
region = us-east-1
output = json
```

Each scenario below adds a new named profile on top of this baseline.
After each scenario's configuration steps, the exact file state is shown
so you can verify your local files match at every point.

---

## 5. Scenario 1 — IAM User on a Local Machine (Priority 2)

> **When to use:** You are a developer working on your local machine.
> You need to authenticate to ECR to push `finedge/ledger-api:v1.0.0`
> as done in Demo 02 Step 4.

### 5.1 What Is an IAM User?

```
IAM User:
  · Permanent identity — exists until you delete it
  · Has a username (human-readable) and optional long-lived access keys
  · Access keys: a pair of Access Key ID (AKIA...) + Secret Access Key
  · Keys do not expire unless you rotate or delete them
  · Permissions: policies attached directly or via a group
  · Best for: individual humans on local machines

In Demo 02:
  Your local machine's IAM user should be in the finedge-developers group
  which has FinEdgeECRPushPolicy attached — this covers all ECR operations
  used in the demo series.
```

### 5.2 Step 1 — Create the IAM User

> **Prerequisite — which credentials run this command?**
> These CLI commands run as your `[default]` admin profile configured in
> Section 0. The admin user has `AdministratorAccess` so it can create IAM
> users and policies. You do NOT yet have an `ecr-demo-user` profile —
> that is what you are creating now. After this scenario, you switch to
> using the `--profile ecr-demo-user` for all ECR operations.

```bash
# Runs as [default] admin profile — no --profile flag needed
aws iam create-user --user-name ecr-demo-user
```

**Expected output:**
```json
{
  "User": {
    "UserId":     "AIDASAMPLEUSERID",
    "UserName":   "ecr-demo-user",
    "Arn":        "arn:aws:iam::123456789012:user/ecr-demo-user",
    "CreateDate": "2026-05-01T10:00:00Z"
  }
}
```

Note the account ID (`123456789012`) from the ARN — used in policies below.

### 5.3 Step 2 — Create the ECR IAM Policy

This policy is the standalone version of the `FinEdgeECRPushPolicy` from
Demo 02. It grants push and pull permissions to all repositories in the account.

```bash
# Create the policy document
cat > /tmp/ecr-demo-policy.json << 'EOF'
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "AllowECRLogin",
      "Effect": "Allow",
      "Action": "ecr:GetAuthorizationToken",
      "Resource": "*"
    },
    {
      "Sid": "AllowECRPullPush",
      "Effect": "Allow",
      "Action": [
        "ecr:BatchCheckLayerAvailability",
        "ecr:GetDownloadUrlForLayer",
        "ecr:BatchGetImage",
        "ecr:PutImage",
        "ecr:InitiateLayerUpload",
        "ecr:UploadLayerPart",
        "ecr:CompleteLayerUpload",
        "ecr:DescribeRepositories",
        "ecr:ListImages"
      ],
      "Resource": "arn:aws:ecr:us-east-1:123456789012:repository/*"
    }
  ]
}
EOF
```

> **Why `ecr:GetAuthorizationToken` always needs `Resource: "*"`:**
> This action operates at the registry level (account + region), not at the
> repository level. AWS does not support scoping it to a specific repository
> ARN. The action only returns an auth token — it cannot read or write image
> data. All actual push/pull permissions are controlled by the `AllowECRPullPush`
> statement which IS scoped to `repository/*`.

**Resource scoping options for `AllowECRPullPush`:**

```json
"Resource": "arn:aws:ecr:us-east-1:123456789012:repository/finedge/ledger-api"
// Exact: only this one repository

"Resource": "arn:aws:ecr:us-east-1:123456789012:repository/finedge/*"
// Namespace: all repos under finedge/ — the Demo 02 pattern

"Resource": "arn:aws:ecr:us-east-1:123456789012:repository/*"
// Account-wide: all repos in us-east-1 for this account

"Resource": "arn:aws:ecr:us-east-1:123456789012:repository/prod-*"
// Prefix-locked: only repos starting with prod-
```

```bash
# Create the managed policy and capture its ARN
POLICY_ARN=$(aws iam create-policy \
  --policy-name ECRDemoPolicy \
  --policy-document file:///tmp/ecr-demo-policy.json \
  --query 'Policy.Arn' \
  --output text)

echo "Policy ARN: $POLICY_ARN"
# arn:aws:iam::123456789012:policy/ECRDemoPolicy

# Attach the policy to the user
aws iam attach-user-policy \
  --user-name ecr-demo-user \
  --policy-arn "$POLICY_ARN"
```

> **Shell quoting rule — common mistake:** The closing `"` must be on the
> same line as the variable. Placing it on the next line embeds a newline
> character inside the ARN string, which AWS rejects:
> ```bash
> ✅ Correct:  --policy-arn "$POLICY_ARN"
> ❌ Wrong:    --policy-arn "$POLICY_ARN
>             "
> ```
> If you see `ValidationError: ARN ... is not valid`, this is the cause.

### 5.4 Step 3 — Generate Access Keys

```bash
aws iam create-access-key --user-name ecr-demo-user
```

**Expected output:**
```json
{
  "AccessKey": {
    "UserName":        "ecr-demo-user",
    "AccessKeyId":     "AKIAIOSFODNN7EXAMPLE",
    "SecretAccessKey": "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
    "Status":          "Active",
    "CreateDate":      "2026-05-01T10:05:00Z"
  }
}
```

> **The `SecretAccessKey` is shown exactly once.** Copy it now to a secure
> location (password manager). You cannot retrieve it again. If lost, delete
> this key pair and create a new one.

### 5.5 Step 4 — Configure the Local Profile

```bash
aws configure --profile ecr-demo-user
# Prompt: AWS Access Key ID:     AKIAIOSFODNN7EXAMPLE
# Prompt: AWS Secret Access Key: wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY
# Prompt: Default region name:   us-east-1
# Prompt: Default output format: json
```

**State of `~/.aws/credentials` after this step:**
```ini

[default]
aws_access_key_id     = AKIA...             <- your admin user keys
aws_secret_access_key = ...
[ecr-demo-user]
aws_access_key_id     = AKIAIOSFODNN7EXAMPLE
aws_secret_access_key = wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY
```

**State of `~/.aws/config` after this step:**
```ini
[default]
region = us-east-1
output = json
[profile ecr-demo-user]
region = us-east-1
output = json
```


### 5.6 Step 5 — Verify Identity and Authenticate to ECR

```bash
# Verify the CLI resolves the correct identity
aws sts get-caller-identity --profile ecr-demo-user
```

**Expected output:**
```json
{
  "UserId":  "AIDASAMPLEUSERID",
  "Account": "123456789012",
  "Arn":     "arn:aws:iam::123456789012:user/ecr-demo-user"
}
```

```bash
# Authenticate Docker to ECR
aws ecr get-login-password --region us-east-1 --profile ecr-demo-user \
  | docker login --username AWS --password-stdin \
    123456789012.dkr.ecr.us-east-1.amazonaws.com
```

**Expected output:**
```
Login Succeeded
```

> **Critical: `--profile` goes on `get-login-password`, NOT on `docker login`.**
> `docker login` has no concept of AWS profiles. The profile tells the AWS CLI
> which identity fetches the ECR token. Docker receives the token via the Unix
> pipe and uses it to authenticate with ECR. This is a common mistake.
>
> Wrong:  `aws ecr get-login-password | docker login --profile ecr-demo-user ...`
> Correct: `aws ecr get-login-password --profile ecr-demo-user | docker login ...`

---

## 6. Scenario 2 — IAM Role on an EC2 Instance via IMDS (Priority 5)

> **When to use:** A script or application running on an EC2 instance needs
> to pull images from ECR. No access keys should be stored on the instance.

### 6.1 What Is IMDS and Why Does It Exist?

**IMDS (Instance Metadata Service)** is a local HTTP endpoint that runs on
every EC2 instance, served by the EC2 hypervisor. It is reachable only from
within the instance itself.

```
http://169.254.169.254/
         ^^^^^^^^^^^
         Link-local address (RFC 3927)
         Routable only on the local link — never from outside the instance
         Served by the EC2 hypervisor, not your OS or application
```

**Why IMDS exists — the problem it solves:**

```
Without IMDS:
  EC2 instance needs to call AWS APIs (pull from ECR, write to S3, etc.)
  It needs credentials to sign those API calls
  Options:
    (a) Store access keys in ~/.aws/credentials on the instance → TERRIBLE
        Keys baked into instance = any compromise gives attacker permanent keys
        Keys survive instance reboots and snapshots
        No automatic rotation
    (b) Pass keys as environment variables → TERRIBLE
        Keys in env visible via /proc filesystem on Linux
        Keys in CloudFormation/user-data scripts get logged

With IMDS:
  Attach an IAM role to the EC2 instance at launch
  AWS injects temporary credentials for that role into IMDS
  CLI queries IMDS → gets fresh temp credentials → signs the API call
  No keys stored anywhere on the instance
  Credentials rotate automatically every ~6 hours
  If the instance is compromised, credentials expire soon and cannot be
  renewed without the IMDS endpoint (which requires being on the instance)
```

**How IMDS stores and serves credentials:**

```
When you attach an IAM role to an EC2 instance:

1. AWS IAM registers the role with the EC2 hypervisor for that instance
2. AWS STS generates a set of temporary credentials for the role:
     AccessKeyId (starts with ASIA... — session credentials)
     SecretAccessKey
     SessionToken
     Expiration (typically 6 hours from issuance)
3. These credentials are written to the IMDS data store on the hypervisor
4. The hypervisor makes them available at:
     http://169.254.169.254/latest/meta-data/iam/security-credentials/<role-name>
5. Every ~6 hours: STS generates new credentials and IMDS is updated
   The old credentials remain valid for a short overlap period
6. No IAM API call from the instance is needed — IMDS is the delivery mechanism

The instance never talks directly to IAM to get its own credentials.
IAM → STS → EC2 hypervisor → IMDS → your CLI/SDK on the instance.
```

> **Why not call IAM directly from the instance?**
> IAM does not have an API for "give me credentials for my own role".
> STS has the `AssumeRole` API, but calling it requires credentials —
> a chicken-and-egg problem. IMDS breaks this cycle: AWS pre-provisions
> credentials into the hypervisor so the instance can bootstrap itself
> without needing credentials to get credentials.

### 6.2 IMDSv1 vs IMDSv2

| | IMDSv1 | IMDSv2 |
|---|---|---|
| How to query | Simple GET — no auth | PUT first to get session token, then GET with token |
| Security | Vulnerable to SSRF attacks (a compromised app can steal instance credentials) | Session token prevents SSRF exploitation |
| Status | Deprecated, disabled on most new instances | Default since 2019, required on all instances launched after 2024 |
| AWS CLI handles it | ✅ automatically (CLI uses IMDSv2) | ✅ automatically |

You never need to manage IMDSv1 vs IMDSv2 yourself — the AWS CLI handles this
automatically. The manual curl examples below show IMDSv2 for understanding.

### 6.3 Step 1 — Create the IAM Role with EC2 Trust Policy

> **Which credentials run these commands?**
> All IAM management commands in Scenario 2 run as the `[default]` admin
> profile from Section 0. The admin user has permission to create roles,
> attach policies, and create instance profiles. The role being created
> (`ECRDemoRole`) is what the EC2 instance will use — not the admin user.

The trust policy says: "EC2 is allowed to assume this role."

```bash
cat > /tmp/ec2-trust-policy.json << 'EOF'
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Principal": { "Service": "ec2.amazonaws.com" },
      "Action": "sts:AssumeRole"
    }
  ]
}
EOF

aws iam create-role \
  --role-name ECRDemoRole \
  --assume-role-policy-document file:///tmp/ec2-trust-policy.json
```

**Expected output:**
```json
{
  "Role": {
    "RoleId":   "AROASAMPLEROLEID",
    "RoleName": "ECRDemoRole",
    "Arn":      "arn:aws:iam::123456789012:role/ECRDemoRole"
  }
}
```

### 6.4 Step 2 — Attach the ECR Policy to the Role

This is the **same `ECRDemoPolicy`** created in Scenario 1 Step 5.3. A
policy is reusable — it can be attached to users, roles, or groups. The
policy document is identical; only the attachment target changes.

```bash
aws iam attach-role-policy \
  --role-name ECRDemoRole \
  --policy-arn "$POLICY_ARN"

# Verify the policy is attached
aws iam list-attached-role-policies \
  --role-name ECRDemoRole \
  --query 'AttachedPolicies[*].{Policy:PolicyName,ARN:PolicyArn}' \
  --output table
```

**Expected output:**
```
-----------------------------------------------------------
|               ListAttachedRolePolicies                  |
+----------------+----------------------------------------+
|  Policy        |  ARN                                   |
+----------------+----------------------------------------+
|  ECRDemoPolicy |  arn:aws:iam::123456789012:policy/...  |
+----------------+----------------------------------------+
```

### 6.5 Step 3 — What Is an Instance Profile and Why Is It Required?

```
The problem:
  IAM Role is an IAM concept — it has an ARN like any IAM resource
  EC2 is a separate service — it does not understand IAM Role ARNs directly
  EC2 needs a "wrapper" resource that it understands: the Instance Profile

Instance Profile:
  · An IAM resource type specifically designed to bridge IAM Roles and EC2
  · Acts as a container that holds exactly ONE IAM role
  · EC2 attaches Instance Profiles (not roles directly)
  · Has its own ARN: arn:aws:iam::123456789012:instance-profile/<name>
  · When AWS Console creates a role with EC2 as trusted entity:
      Console automatically creates a matching instance profile
      Profile gets the same name as the role — you never notice it
  · When using CLI: you must create the instance profile explicitly

Is Instance Profile only for EC2?
  YES — Instance Profiles are an EC2-specific concept.
  ECS tasks use taskRoleArn directly in the task definition.
  Lambda uses its execution role ARN directly.
  Only EC2 requires the Instance Profile wrapper.
```

```bash
# Create the Instance Profile
aws iam create-instance-profile \
  --instance-profile-name ECRDemoInstanceProfile

# Add the role into the profile (a profile can hold exactly one role)
aws iam add-role-to-instance-profile \
  --instance-profile-name ECRDemoInstanceProfile \
  --role-name ECRDemoRole
```

### 6.6 Step 4 — Launch a Temporary EC2 Instance to Test

Launch a minimal Amazon Linux 2023 instance to verify IMDS + ECR authentication.

**Via AWS Console:**

1. Navigate to **EC2 → Instances → Launch instances**

| Field | Value | Why |
|---|---|---|
| Name | `ecr-imds-test` | Identify this as a temp test instance |
| AMI | **Amazon Linux 2023** (free tier) | Latest Amazon Linux, ECR tools pre-available |
| Instance type | **t3.micro** (free tier eligible) | Minimum viable for CLI testing |
| Key pair | Create new or select existing | Required to SSH in for verification |
| IAM instance profile | **ECRDemoInstanceProfile** | This is what gives the instance the role |
| Security group | Allow SSH (22) from your IP | Required to connect |

2. Click **Launch instance**
3. Wait until instance State = **Running**, Status checks = **2/2 passed**

**Get the public IP:**
```bash
INSTANCE_ID="i-0abcd1234efgh5678"   # replace with your instance ID

aws ec2 describe-instances \
  --instance-ids "$INSTANCE_ID" \
  --query 'Reservations[0].Instances[0].PublicIpAddress' \
  --output text
```

**SSH into the instance:**
```bash
ssh -i your-key.pem ec2-user@<public-ip>
```

### 6.7 Step 5 — Verify IMDS Is Working (From Inside the Instance)

Once connected via SSH, run these commands **on the EC2 instance**:

```bash
# Step 1: Get a session token (IMDSv2 required)
IMDS_TOKEN=$(curl -s -X PUT \
  "http://169.254.169.254/latest/api/token" \
  -H "X-aws-ec2-metadata-token-ttl-seconds: 21600")

echo "IMDS token obtained: ${#IMDS_TOKEN} characters"

# Step 2: Find which role is attached to this instance
curl -s \
  -H "X-aws-ec2-metadata-token: $IMDS_TOKEN" \
  http://169.254.169.254/latest/meta-data/iam/security-credentials/
```

**Expected output:**
```
ECRDemoRole
```

```bash
# Step 3: Fetch the temporary credentials for the role
curl -s \
  -H "X-aws-ec2-metadata-token: $IMDS_TOKEN" \
  http://169.254.169.254/latest/meta-data/iam/security-credentials/ECRDemoRole
```

**Expected output:**
```json
{
  "Code":            "Success",
  "LastUpdated":     "2026-05-01T09:00:00Z",
  "Type":            "AWS-HMAC",
  "AccessKeyId":     "ASIAIOSFODNN7EXAMPLE",
  "SecretAccessKey": "tempSecretKey...",
  "Token":           "AQoXnyc4lcB...",
  "Expiration":      "2026-05-01T15:00:00Z"
}
```

Note: the `AccessKeyId` starts with `ASIA` — this is a session credential
(temporary), not a long-lived key (which starts with `AKIA`).

```bash
# Step 4: Verify the AWS CLI uses IMDS automatically (no config files needed)
aws sts get-caller-identity
```

**Expected output:**
```json
{
  "UserId":  "AROASAMPLEROLEID:i-0abcd1234efgh5678",
  "Account": "123456789012",
  "Arn":     "arn:aws:sts::123456789012:assumed-role/ECRDemoRole/i-0abcd1234efgh5678"
}
```

The `assumed-role` in the ARN confirms the instance is using the role via IMDS.

```bash
# Step 5: Authenticate to ECR — just works, no configuration needed
aws ecr get-login-password --region us-east-1 \
  | docker login --username AWS --password-stdin \
    123456789012.dkr.ecr.us-east-1.amazonaws.com
```

**Expected output:**
```
Login Succeeded
```

> **IMDS provides identity — IAM policy controls access.**
> If ECRDemoRole does NOT have `ecr:GetAuthorizationToken`, IMDS works
> correctly (credentials are fetched) but ECR rejects the call:
>
> ```
> An error occurred (AccessDeniedException) when calling the
> GetAuthorizationToken operation: User:
> arn:aws:sts::123456789012:assumed-role/ECRDemoRole/i-0abc...
> is not authorized to perform: ecr:GetAuthorizationToken on resource: *
> ```
>
> This is the most common role-based access failure. The fix is adding the
> ECR policy to the role — not to IMDS (which has no concept of permissions).

### 6.8 Step 6 — Cleanup: Terminate the Test Instance

```bash
aws ec2 terminate-instances --instance-ids "$INSTANCE_ID"
```

> **Terminate immediately** after testing — EC2 charges by the second.
> A t3.micro costs ~$0.0104/hour. Forgetting it running overnight = ~$0.25.
> Terminating (not stopping) releases all resources.

### 6.9 IMDS Flow Diagram

```
EC2 Instance (ECRDemoRole attached via Instance Profile)
│
│  aws ecr get-login-password --region us-east-1
│  (no ~/.aws/credentials file, no env vars)
│
▼
┌───────────────────────────────────────────────────┐
│  AWS CLI — credential chain walk                  │
│  Priority 1: env vars AWS_ACCESS_KEY_ID?  No      │
│  Priority 2: ~/.aws/credentials?          No      │
│  Priority 3: ~/.aws/config role chain?    No      │
│  Priority 4: SSO cache?                   No      │
│  Priority 5: IMDS endpoint?               YES     │
└──────────────────────┬────────────────────────────┘
                       │ HTTP PUT (get session token, IMDSv2)
                       │ HTTP GET (get credentials for ECRDemoRole)
                       │ http://169.254.169.254/... (link-local)
                       ▼
        ┌──────────────────────────────────┐
        │  IMDS (EC2 hypervisor layer)     │
        │  Returns temp credentials:       │
        │  AccessKeyId: ASIA...            │
        │  SecretAccessKey: temp...        │
        │  Token: AQoX...                  │
        │  Expiration: ~6hr from now       │
        │  Auto-rotates before expiry      │
        └──────────────┬───────────────────┘
                       │ temp credentials returned to CLI
                       ▼
┌───────────────────────────────────────────────────┐
│  CLI signs GetAuthorizationToken request          │
│  using the temp credentials from IMDS             │
│  → proceeds as described in Section 10            │
└───────────────────────────────────────────────────┘
```

### 6.10 Local Config File State After Scenario 2

All the work in Scenario 2 happened on the EC2 instance — not your local
machine. Your local config files are unchanged from where Scenario 1 left them.

> **Your local `~/.aws/credentials` is unchanged:**
> ```ini
> [default]
> aws_access_key_id     = AKIAIOSFODNN7EXAMPLE       <- admin user (Section 0)
> aws_secret_access_key = wJalrXUtnFEMI/K7MDENG/...
>
> [ecr-demo-user]
> aws_access_key_id     = AKIAI44QH8DHBEXAMPLE       <- dev user (Scenario 1)
> aws_secret_access_key = je7MtGbClwBF/2Zp9Utk/...
> ```
>
> **Your local `~/.aws/config` is unchanged:**
> ```ini
> [default]
> region = us-east-1
> output = json
>
> [profile ecr-demo-user]
> region = us-east-1
> output = json
> ```
>
> The EC2 instance had no config files at all — IMDS (Priority 5) provided
> credentials automatically via the attached Instance Profile. No local file
> changes are needed for EC2 + IMDS authentication.

---

## 7. Scenario 3 — Assuming a Role Locally via Profile Chaining (Priority 3)

> **When to use:** You are on a local machine and need to assume a
> restricted role (e.g. a prod-only role) before pushing to a production
> ECR repository. You authenticate as your base IAM user, then assume the role.

### 7.1 How Role Assumption Works Locally

```
Your IAM user (ecr-demo-user) has keys in ~/.aws/credentials
│
│  The ecr-role profile in ~/.aws/config says:
│    role_arn       = arn:aws:iam::123456789012:role/ECRDemoRole
│    source_profile = ecr-demo-user
│
▼
AWS CLI reads [ecr-demo-user] keys from ~/.aws/credentials
Uses them to call STS:AssumeRole for ECRDemoRole
STS validates:
  (1) Does ECRDemoRole's trust policy allow ecr-demo-user to assume it?
  (2) Does ecr-demo-user have sts:AssumeRole permission in their policy?
  Both must be true — this is the two-way permission requirement
STS returns: AccessKeyId (ASIA...) + SecretAccessKey + SessionToken (1hr)
CLI caches these in ~/.aws/cli/cache/<hash>.json
CLI uses the temp credentials to sign the actual ECR API call
```

### 7.2 The Two-Way Permission Requirement for Role Assumption

This is what caused the failure you saw in testing. Role assumption requires
permissions on BOTH sides — most documentation only shows one side.

```
SIDE 1 — Trust policy on the ROLE (who is allowed to assume this role?):
  The role's trust policy must include the user as a trusted principal.

SIDE 2 — Identity policy on the USER (can the user call sts:AssumeRole?):
  The user's policy must explicitly allow sts:AssumeRole on the role ARN.
```

Without BOTH, `aws sts get-caller-identity --profile ecr-role` fails with:
```
An error occurred (AccessDenied) when calling the AssumeRole operation:
User: arn:aws:iam::123456789012:user/ecr-demo-user is not authorized
to perform: sts:AssumeRole on resource:
arn:aws:iam::123456789012:role/ECRDemoRole
```

### 7.3 Step 1 — Create the Dev-Only Policy for ecr-demo-user

First, update `ecr-demo-user` so it only has access to **dev** repositories.
This makes the role assumption meaningful — the user cannot reach prod directly.

> **Which credentials run these commands?**
> Steps 7.3, 7.4, and 7.5 run as the `[default]` admin profile from Section 0.The admin user has permission to update trust policies and create new IAM policies.

```bash
# Create a dev-scoped ECR policy
cat > /tmp/ecr-dev-policy.json << 'EOF'
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "AllowECRLogin",
      "Effect": "Allow",
      "Action": "ecr:GetAuthorizationToken",
      "Resource": "*"
    },
    {
      "Sid": "AllowDevECRPullPush",
      "Effect": "Allow",
      "Action": [
        "ecr:BatchCheckLayerAvailability",
        "ecr:GetDownloadUrlForLayer",
        "ecr:BatchGetImage",
        "ecr:PutImage",
        "ecr:InitiateLayerUpload",
        "ecr:UploadLayerPart",
        "ecr:CompleteLayerUpload",
        "ecr:DescribeRepositories",
        "ecr:ListImages"
      ],
      "Resource": "arn:aws:ecr:us-east-1:123456789012:repository/finedge/*"
    }
  ]
}
EOF

DEV_POLICY_ARN=$(aws iam create-policy \
  --policy-name ECRDevPolicy \
  --policy-document file:///tmp/ecr-dev-policy.json \
  --query 'Policy.Arn' \
  --output text)

echo "Dev Policy ARN: $DEV_POLICY_ARN"

# Detach the broad ECRDemoPolicy from the user (attached in Scenario 1)
aws iam detach-user-policy \
  --user-name ecr-demo-user \
  --policy-arn "$POLICY_ARN"

# Attach the narrower dev-only policy
aws iam attach-user-policy \
  --user-name ecr-demo-user \
  --policy-arn "$DEV_POLICY_ARN"
```

> **Shell quoting rule:** When referencing a variable in a flag value, the
> closing `"` must be on the same line as the variable name:
> ```bash
> ✅ Correct:  --policy-arn "$DEV_POLICY_ARN"
> ❌ Wrong:    --policy-arn "$DEV_POLICY_ARN   ← newline inside the string
>             "
> ```
> A newline embedded in the ARN causes `ValidationError: ARN is not valid`.

**Verify: ecr-demo-user now has ONLY dev access:**
```bash
aws iam list-attached-user-policies \
  --user-name ecr-demo-user \
  --query 'AttachedPolicies[*].PolicyName' \
  --output text
# Expected: ECRDevPolicy
```

### 7.4 Step 2 — Create the Prod Role with Prod-Only Policy

Create `ECRProdRole` — a role granting access to production repositories only.
This is a **human elevated role**, completely separate from `ECRDemoRole`
(the EC2 instance role from Scenario 2). In real environments these are always
distinct — an EC2 machine role and a developer's elevated role serve different
principals and must never be combined.

```bash
# Trust policy: only specific IAM users can assume this role (NOT EC2 service)
cat > /tmp/prod-role-trust-policy.json << 'EOF'
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "AllowAuthorisedDevelopers",
      "Effect": "Allow",
      "Principal": {
        "AWS": "arn:aws:iam::123456789012:user/ecr-demo-user"
      },
      "Action": "sts:AssumeRole"
    }
  ]
}
EOF

aws iam create-role \
  --role-name ECRProdRole \
  --assume-role-policy-document file:///tmp/prod-role-trust-policy.json \
  --description "Assumed by developers when pushing to production ECR repositories"
```

**Expected output:**
```json
{
  "Role": {
    "RoleName": "ECRProdRole",
    "Arn":      "arn:aws:iam::123456789012:role/ECRProdRole"
  }
}
```

```bash
# Prod-scoped ECR policy — prod/* repositories only
cat > /tmp/ecr-prod-policy.json << 'EOF'
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "AllowECRLogin",
      "Effect": "Allow",
      "Action": "ecr:GetAuthorizationToken",
      "Resource": "*"
    },
    {
      "Sid": "AllowProdECRPullPush",
      "Effect": "Allow",
      "Action": [
        "ecr:BatchCheckLayerAvailability",
        "ecr:GetDownloadUrlForLayer",
        "ecr:BatchGetImage",
        "ecr:PutImage",
        "ecr:InitiateLayerUpload",
        "ecr:UploadLayerPart",
        "ecr:CompleteLayerUpload",
        "ecr:DescribeRepositories",
        "ecr:ListImages"
      ],
      "Resource": "arn:aws:ecr:us-east-1:123456789012:repository/prod/*"
    }
  ]
}
EOF

PROD_POLICY_ARN=$(aws iam create-policy \
  --policy-name ECRProdPolicy \
  --policy-document file:///tmp/ecr-prod-policy.json \
  --query 'Policy.Arn' \
  --output text)

echo "Prod Policy ARN: $PROD_POLICY_ARN"

# Attach prod policy to the prod role
aws iam attach-role-policy \
  --role-name ECRProdRole \
  --policy-arn "$PROD_POLICY_ARN"
```

### 7.5 Step 3 — Grant ecr-demo-user Permission to Assume ECRProdRole

Side 2 of the two-way requirement. The role's trust policy (Side 1) was set
in Step 7.4. Now grant the user the explicit right to call `sts:AssumeRole`.

```bash
cat > /tmp/allow-assume-prod-role.json << 'EOF'
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "AllowAssumeECRProdRole",
      "Effect": "Allow",
      "Action": "sts:AssumeRole",
      "Resource": "arn:aws:iam::123456789012:role/ECRProdRole"
    }
  ]
}
EOF

ASSUMEROLE_POLICY_ARN=$(aws iam create-policy \
  --policy-name AllowAssumeECRProdRole \
  --policy-document file:///tmp/allow-assume-prod-role.json \
  --query 'Policy.Arn' \
  --output text)

aws iam attach-user-policy \
  --user-name ecr-demo-user \
  --policy-arn "$ASSUMEROLE_POLICY_ARN"
```

**Verify ecr-demo-user has exactly two policies:**
```bash
aws iam list-attached-user-policies \
  --user-name ecr-demo-user \
  --query 'AttachedPolicies[*].PolicyName' \
  --output text
# Expected: ECRDevPolicy   AllowAssumeECRProdRole
```

```
Permission summary at this point:

  ecr-demo-user (direct policies):
    ECRDevPolicy            → push/pull finedge/* repos ONLY
    AllowAssumeECRProdRole  → can call sts:AssumeRole on ECRProdRole only

  ECRProdRole:
    ECRProdPolicy           → push/pull prod/* repos ONLY
    Trust policy            → only ecr-demo-user can assume this role
```

### 7.6 Step 4 — Add the ecr-prod Profile to Config

**State of `~/.aws/credentials` at this point (roles never have entries here):**
```ini
[default]
aws_access_key_id     = AKIAIOSFODNN7EXAMPLE       <- admin user (Section 0)
aws_secret_access_key = wJalrXUtnFEMI/K7MDENG/...

[ecr-demo-user]
aws_access_key_id     = AKIAI44QH8DHBEXAMPLE       <- dev user (Scenario 1)
aws_secret_access_key = je7MtGbClwBF/2Zp9Utk/...
```

**State of `~/.aws/config` after adding the prod role profile:**
```ini
[default]
region = us-east-1
output = json

[profile ecr-demo-user]
region = us-east-1
output = json

[profile ecr-prod]
role_arn       = arn:aws:iam::123456789012:role/ECRProdRole
source_profile = ecr-demo-user
region         = us-east-1
```

> **Why `source_profile = ecr-demo-user` and not `default`?**
> The `source_profile` is the identity that calls `STS:AssumeRole`. Using
> `ecr-demo-user` here means CloudTrail records: "user/ecr-demo-user assumed
> ECRProdRole at 14:32 from IP x.x.x.x" — precise audit trail. Using the
> admin `default` profile would obscure who actually triggered the prod push.

### 7.7 Step 5 — Confirm the Permission Boundary Works

Before testing role assumption, verify the user cannot reach prod directly:

```bash
# Attempt to list a prod repo with the dev profile — must fail
aws ecr describe-repositories \
  --repository-names "prod/ledger-api" \
  --profile ecr-demo-user
```

**Expected output:**
```
An error occurred (AccessDeniedException): User: arn:aws:iam::123456789012:user/ecr-demo-user
is not authorized to perform: ecr:DescribeRepositories on resource: prod/ledger-api
```

This confirms the boundary is working: `ecr-demo-user` cannot access `prod/*` directly.

### 7.8 Step 6 — Verify Role Assumption Works

```bash
aws sts get-caller-identity --profile ecr-prod
```

**Expected output:**
```json
{
  "UserId":  "AROASAMPLEROLEID2:ecr-prod",
  "Account": "123456789012",
  "Arn":     "arn:aws:sts::123456789012:assumed-role/ECRProdRole/ecr-prod"
}
```

The `assumed-role` in the ARN confirms temporary credentials from `ECRProdRole`.

```bash
# View the cached STS credentials
ls ~/.aws/cli/cache/
# One JSON file per assumed role — valid 1 hour, auto-refreshed by CLI
```

### 7.9 Step 7 — Authenticate to Prod ECR Using the Assumed Role

```bash
aws ecr get-login-password --region us-east-1 --profile ecr-prod \
  | docker login --username AWS --password-stdin \
    123456789012.dkr.ecr.us-east-1.amazonaws.com
```

**Expected output:**
```
Login Succeeded
```

After this, `docker push 123456789012.../prod/ledger-api:v1.0.0` succeeds
because the assumed role has `ECRProdPolicy` allowing `prod/*`.
The same push with `--profile ecr-demo-user` would give `Access Denied`
on the actual image push — confirming the permission boundary is enforced.

> **ExpiredTokenException after 1 hour:**
> Assumed role sessions default to 1 hour. The CLI auto-refreshes from the
> cache, but if the cache becomes corrupt or the source user's session expires:
> ```
> Error when retrieving credentials from assume-role:
> ExpiredTokenException: Token has expired and refresh failed
> ```
> Fix: delete the cache file
> ```bash
> # Fix: delete cache and re-assume
> rm -rf ~/.aws/cli/cache/
> aws sts get-caller-identity --profile ecr-prod
> ```


## 8. Scenario 4 — IAM Role in an ECS Container (Priority 6)

> **When to use:** Your application code runs inside an ECS Fargate task
> and needs to make AWS API calls (call ECR, write to DynamoDB, read from
> S3, etc.). No config files exist inside the container.

### 8.1 What Is the ECS Agent?

The ECS Agent is a daemon process that runs on the underlying EC2 host
that powers your ECS tasks (even for Fargate — there is always a host).

```
ECS Agent responsibilities:
  · Receives task launch instructions from the ECS control plane
  · Pulls the container image from ECR (using executionRoleArn)
  · Starts and monitors the container process
  · Reports task health and status back to ECS
  · Injects credential information into the task's environment
  · Serves the task-level credential endpoint (http://169.254.170.2/...)
  · Manages task networking (awsvpc ENI attachment)
  · Routes container stdout to CloudWatch (awslogs driver)

For Fargate:
  The ECS Agent runs on AWS-managed infrastructure you never see.
  You interact with it indirectly through task definitions and service config.

For EC2 launch type (Demo 08):
  The ECS Agent runs as a daemon on your EC2 instances.
  You can see it: sudo systemctl status ecs
```

> **ECS architecture** (components, networking, high availability, scaling,
> and how they interwork) is covered in depth in
> **Demo 03: ECS Architecture — Components, Networking, High Availability & Scaling**

### 8.2 Why ECS Tasks Cannot Use the EC2 IMDS Endpoint

```
EC2 IMDS endpoint: http://169.254.169.254/
ECS credential endpoint: http://169.254.170.2/

Why different endpoints?

IMDS (169.254.169.254) is tied to the EC2 INSTANCE:
  It returns credentials for the role attached to the INSTANCE
  If ECS tasks could access it, all tasks on the same EC2 host
  would share the SAME credentials (the instance role)
  → No task-level isolation
  → Task A could access resources meant only for Task B
  → Security violation

ECS task metadata endpoint (169.254.170.2) is tied to the TASK:
  The ECS Agent generates a unique UUID path per task launch
  Each task container gets a different env var path
  The endpoint returns credentials for THAT TASK's taskRoleArn only
  → Task-level isolation
  → Task A gets credentials for its role only
  → Task B gets credentials for its role only, even on the same host

ECS actually blocks IMDS access from within task containers by default.
This forces all credential fetching through the task-level endpoint.
```

### 8.3 Step 1 — Configure taskRoleArn in the Task Definition

In the ECS task definition (covered in Demo 04), specify the role:

```json
{
  "family": "finedge-ledger-api",
  "executionRoleArn": "arn:aws:iam::123456789012:role/ecsTaskExecutionRole",
  "taskRoleArn":      "arn:aws:iam::123456789012:role/ECRDemoRole",
  "containerDefinitions": [...]
}
```

The two roles serve completely different purposes:

```
┌───────────────────────────────────────────────────────────────────┐
│  executionRoleArn  (used by ECS Agent — not your code)            │
│                                                                   │
│  Used: BEFORE and DURING task startup                             │
│  Who:  ECS Agent / Fargate infrastructure                         │
│  What: Pull the container image from ECR                          │
│        Create CloudWatch log stream                               │
│        Write container stdout to CloudWatch                       │
│        Inject secrets from Secrets Manager at startup             │
│                                                                   │
│  Kubernetes equivalent: kubelet's node IAM role                   │
└───────────────────────────────────────────────────────────────────┘

┌───────────────────────────────────────────────────────────────────┐
│  taskRoleArn  (used by your application code)                     │
│                                                                   │
│  Used: WHILE the container is running                             │
│  Who:  Your application, AWS CLI/SDK inside the container         │
│  What: Any AWS API call your code makes                           │
│        aws ecr get-login-password → needs ecr:GetAuthorizationToken│
│        aws s3 cp ...              → needs s3:GetObject             │
│        aws dynamodb put-item ...  → needs dynamodb:PutItem         │
│                                                                   │
│  Kubernetes equivalent: IRSA (IAM Roles for Service Accounts)     │
└───────────────────────────────────────────────────────────────────┘

Most common ECS IAM mistake:
  Adding application permissions to executionRoleArn
  → "My app gets AccessDenied calling DynamoDB, let me add it to executionRoleArn"
  → WRONG. The app uses taskRoleArn.
  executionRoleArn stops being relevant once the container is running.
```

### 8.4 Step 2 — How the ECS Agent Injects Credentials

When ECS starts your task:

```
ECS control plane → ECS Agent on the host:
  "Start task with taskRoleArn = ECRDemoRole"

ECS Agent:
  1. Calls STS to assume ECRDemoRole and get temp credentials
  2. Generates a unique UUID: a1b2c3d4-5678-abcd-efgh-123456789abc
  3. Stores the temp credentials mapped to this UUID internally
  4. When starting the container, injects the env var:
     AWS_CONTAINER_CREDENTIALS_RELATIVE_URI=/v2/credentials/a1b2c3d4-...
  5. Starts serving http://169.254.170.2/v2/credentials/a1b2c3d4-...
     which returns the temp credentials for ECRDemoRole

Inside the container:
  AWS CLI credential chain:
    Priority 1: env vars AWS_ACCESS_KEY_ID? No
    Priority 2: ~/.aws/credentials?         No (no file exists)
    Priority 3: ~/.aws/config?              No (no file exists)
    Priority 4: SSO cache?                  No
    Priority 5: IMDS 169.254.169.254?       Blocked by ECS networking
    Priority 6: AWS_CONTAINER_CREDENTIALS_RELATIVE_URI? YES → use it
```

### 8.5 Step 3 — Verify From Inside an ECS Container

Connect to a running ECS task using ECS Exec (covered in Demo 04):

```bash
# From your local machine
aws ecs execute-command \
  --cluster finedge-cluster \
  --task <task-arn> \
  --container ledger-api \
  --command "/bin/sh" \
  --interactive
```

Once inside the container:

```bash
# Check the injected env var
echo $AWS_CONTAINER_CREDENTIALS_RELATIVE_URI
# /v2/credentials/a1b2c3d4-5678-abcd-efgh-123456789abc

# Fetch credentials directly from the endpoint (the CLI does this automatically)
curl -s http://169.254.170.2${AWS_CONTAINER_CREDENTIALS_RELATIVE_URI}
# {
#   "RoleArn":         "arn:aws:iam::123456789012:role/ECRDemoRole",
#   "AccessKeyId":     "ASIAIOSFODNN7EXAMPLE",
#   "SecretAccessKey": "tempContainerSecret...",
#   "Token":           "AQoXnyc4lcBcontainerToken...",
#   "Expiration":      "2026-05-01T16:00:00Z"
# }

# Verify the AWS CLI uses the task role automatically
aws sts get-caller-identity
# {
#   "Arn": "arn:aws:sts::123456789012:assumed-role/ECRDemoRole/..."
# }

# ECR login works — no profile, no config files needed
aws ecr get-login-password --region us-east-1 \
  | docker login --username AWS --password-stdin \
    123456789012.dkr.ecr.us-east-1.amazonaws.com
```

> **Never use `--profile` inside ECS containers.** There are no config
> files inside the container. The credential chain finds the task credentials
> automatically via Priority 6. Adding `--profile` makes the CLI look for a
> named profile in files that do not exist — the command fails before the
> chain reaches Priority 6.

---

## 9. IAM User vs IAM Role — Decision Guide

| Aspect | IAM User | IAM Role |
|---|---|---|
| **Identity type** | Permanent — exists until deleted | Temporary — assumed by a service or person |
| **Credentials** | Long-lived access keys (no expiry unless rotated) | Short-lived temp credentials (15min–12hr) |
| **Where credentials live** | `~/.aws/credentials` on your machine | Injected by AWS (IMDS, ECS agent, STS) |
| **Best for** | Local developer machines | EC2, ECS, Lambda, cross-account, CI/CD |
| **Security risk** | Keys can leak if file is exposed or committed to git | No persistent keys to steal |
| **Rotation** | Manual — you delete and re-create key pairs | Automatic — STS rotates every session |
| **Audit trail** | CloudTrail shows `user/ecr-demo-user` | CloudTrail shows `assumed-role/ECRDemoRole/session` |

**Decision flowchart:**

```
Where is the code running?
│
├── Your laptop / dev machine
│     → IAM User with keys in ~/.aws/credentials
│
├── EC2 instance
│     → IAM Role via Instance Profile → IMDS (Priority 5)
│     → Never store keys on EC2
│
├── ECS task (Fargate or EC2 launch type)
│     → taskRoleArn in task definition → ECS container provider (Priority 6)
│     → Never use --profile or config files inside containers
│
├── CI/CD pipeline (GitHub Actions, GitLab, CodeBuild)
│     → IAM Role via OIDC federation → env vars (Priority 1)
│     → No long-lived keys
│
└── Lambda function
      → Lambda execution role → automatically available to the SDK
      → Same concept as ECS taskRoleArn for Lambda
```

---

## 10. Command Deep Dive — `aws ecr get-login-password`

### 10.1 Correct Syntax

```bash
# Without profile (uses default credential chain)
aws ecr get-login-password --region us-east-1

# With a named profile (Scenario 1 and 3)
aws ecr get-login-password --region us-east-1 --profile ecr-demo-user

# Full pipeline with profile — Demo 02 pattern
aws ecr get-login-password --region us-east-1 --profile ecr-demo-user \
  | docker login --username AWS --password-stdin \
    123456789012.dkr.ecr.us-east-1.amazonaws.com

# On EC2 or ECS — no profile needed, credential chain handles it
aws ecr get-login-password --region us-east-1 \
  | docker login --username AWS --password-stdin \
    123456789012.dkr.ecr.us-east-1.amazonaws.com
```

> **`--profile` is a flag with a value, not a positional argument.**
> `aws ecr get-login-password --region us-east-1 ecr-demo-user` is wrong —
> `ecr-demo-user` as a bare word at the end is not interpreted as a profile.
> Always: `--profile ecr-demo-user`

### 10.2 What This Command Does

Calls the ECR `GetAuthorizationToken` API using your current credentials
and prints a single temporary password string to stdout. Nothing is written
to any file. Nothing is sent to Docker. It is password retrieval only.

**Output:**
```
eyJwYXlsb2FkIjoiQ0M2T1ZHVDF....(very long base64 string)....3NlY3JldCI6IlRlbXBvcmFyeVRva2VuIn0=
```

- Base64-encoded JSON payload — not human readable
- The `AWS:` prefix has already been stripped by the CLI
- Valid for exactly **12 hours**
- Scoped to all repositories in the account + region (not per repository)

### 10.3 End-to-End Flow

```
Your Terminal
│  aws ecr get-login-password --region us-east-1 --profile ecr-demo-user
│
▼
┌──────────────────────────────────────────────────┐
│  AWS CLI                                         │
│  ① Reads --region → us-east-1                   │
│  ② Reads --profile → ecr-demo-user              │
│  ③ Walks credential chain:                      │
│     Finds [ecr-demo-user] in ~/.aws/credentials  │
│     AccessKeyId: AKIAI44...                      │
│  ④ Builds request body: {} (no parameters)      │
│  ⑤ Signs with SigV4 (HMAC-SHA256)              │
└──────────────────────────┬───────────────────────┘
                           │ HTTPS POST (SigV4 signed)
                           │ https://ecr.us-east-1.amazonaws.com/
                           │ X-Amz-Target: GetAuthorizationToken
                           ▼
             ┌─────────────────────────────┐
             │  ECR Control Plane API      │
             │  ① Verifies SigV4 signature │
             │  ② Checks IAM policy:       │
             │     ecr:GetAuthorizationToken│
             │  ③ Calls STS internally     │
             │  ④ Returns 12hr token       │
             └──────────────┬──────────────┘
                            │ JSON:
                            │ { "authorizationData": [{
                            │   "authorizationToken": "QVNT...",
                            │   "expiresAt": "2026-05-01T22:00:00Z"
                            │ }]}
                            ▼
┌──────────────────────────────────────────────────┐
│  AWS CLI post-processing                         │
│  ① Decodes base64("QVNT...") → "AWS:eyJ..."     │
│  ② Strips "AWS:" prefix                         │
│  ③ Prints raw password to stdout                │
└──────────────────────────┬───────────────────────┘
                           │ stdout: eyJwYXls...
                           ▼
               (piped to docker login via |)
```

### 10.4 Available Options

| Option | Example | Effect |
|---|---|---|
| `--region` | `--region eu-west-1` | Target region — must match your ECR registry region |
| `--profile` | `--profile ecr-demo-user` | Use a named profile from `~/.aws/config` |
| `--debug` | `--debug` | Print full HTTP request/response for troubleshooting |
| `--endpoint-url` | `--endpoint-url http://localhost:4566` | Override endpoint (LocalStack testing) |

---

## 11. Command Deep Dive — `docker login`

### 11.1 What This Command Does

Receives the ECR token (piped from `get-login-password`), sends it to the
Docker daemon, which validates it against the ECR registry. On success,
stores the credential in `~/.docker/config.json` for automatic use by all
subsequent `docker push` and `docker pull` commands.

### 11.2 The Registry URL Structure

```
123456789012 . dkr.ecr . us-east-1 . amazonaws.com
└─Account ID─┘ └─ECR──┘ └─Region──┘ └──AWS domain─┘

The account ID in the URL is what makes multi-account logins work without
conflict — each account has a unique URL, Docker stores them separately.
```

### 11.3 `--password-stdin` vs `--password <value>`

Always use `--password-stdin`:

```
--password-stdin ✅
  Password travels through Unix pipe (kernel memory buffer)
  Never written to disk as a temp file
  Not visible in ps aux, ~/.bash_history, or CI/CD logs

--password <value> ❌
  Password is a CLI argument — part of the process command line
  Visible in ps aux while the command runs
  Saved in ~/.bash_history
  Docker prints: "WARNING! Using --password via the CLI is insecure"
```

### 11.4 End-to-End Flow

```
stdin: eyJwYXls...  (piped from get-login-password)
│
▼
┌──────────────────────────────────────────────────┐
│  Docker CLI                                      │
│  ① Reads password from stdin until EOF          │
│  ② Sends to Docker daemon via Unix socket        │
│     POST /var/run/docker.sock /v1.41/auth        │
│     Body: { username: "AWS",                     │
│             password: "eyJwYXls...",              │
│             serveraddress: "https://123..." }    │
└──────────────────────────┬───────────────────────┘
                           │ IPC over Unix socket (no network)
                           ▼
┌──────────────────────────────────────────────────┐
│  Docker Daemon                                   │
│  ① Builds Basic auth header:                    │
│     base64("AWS:eyJwYXls...") → "QVNT..."       │
│  ② HTTPS GET to ECR registry /v2/               │
│     Authorization: Basic QVNT...                │
└──────────────────────────┬───────────────────────┘
                           │ HTTPS
                           ▼
             ┌─────────────────────────────┐
             │  ECR Registry (Data Plane)  │
             │  ① Decodes Basic auth       │
             │  ② Verifies username = AWS  │
             │  ③ Validates the token      │
             │  HTTP 200 OK                │
             └──────────────┬──────────────┘
                            ▼
┌──────────────────────────────────────────────────┐
│  Docker Daemon writes ~/.docker/config.json:     │
│  {                                               │
│    "auths": {                                    │
│      "123456789012.dkr.ecr.us-east-1...": {     │
│        "auth": "QVNT..."                         │
│      }                                           │
│    }                                             │
│  }                                               │
└──────────────────────────────────────────────────┘
                           │
                           ▼
               stdout: "Login Succeeded"
               (valid for 12 hours)
```

### 11.5 What `~/.docker/config.json` Looks Like After Login

```json
{
  "auths": {
    "123456789012.dkr.ecr.us-east-1.amazonaws.com": {
      "auth": "QVNTXXXXXXXXXXXXXXXX..."
    }
  }
}
```

Decode to verify:
```bash
cat ~/.docker/config.json \
  | jq -r '.auths["123456789012.dkr.ecr.us-east-1.amazonaws.com"].auth' \
  | base64 -d
# Output: AWS:eyJwYXls...
```

> This file is **plain text, not encrypted.** Anyone who can read it has
> your ECR token. Use the ECR credential helper (Section 13.5) to avoid
> storing the token in this file entirely.

---

## 12. The Complete Authentication Pipeline

```
Scenario 1: Local IAM User
─────────────────────────────────────────────────────────────────────
~/.aws/credentials [ecr-demo-user]
~/.aws/config      [profile ecr-demo-user]
IAM policy: ECRDemoPolicy (includes GetAuthorizationToken)
Docker daemon running
         │
         ▼
aws ecr get-login-password --region us-east-1 --profile ecr-demo-user
         │ HTTPS SigV4 to ECR
         │ ECR validates identity + permission
         │ Returns 12hr base64 token
         │ CLI strips AWS: prefix → prints raw token
         │ stdout → pipe →
         ▼
docker login --username AWS --password-stdin <ecr-registry>
         │ /var/run/docker.sock
         │ Docker daemon validates token vs ECR registry
         │ Stores in ~/.docker/config.json
         ▼
"Login Succeeded" — valid 12 hours

─────────────────────────────────────────────────────────────────────
Scenario 2: EC2 Instance with IAM Role via IMDS
─────────────────────────────────────────────────────────────────────
(no config files)
IAM role ECRDemoRole attached via Instance Profile
IMDS auto-provides temp credentials
         │
         ▼
aws ecr get-login-password --region us-east-1
(same from here — IMDS provides the credentials, flow is identical)

─────────────────────────────────────────────────────────────────────
Scenario 4: ECS Container with taskRoleArn
─────────────────────────────────────────────────────────────────────
(no config files inside container)
AWS_CONTAINER_CREDENTIALS_RELATIVE_URI env var injected by ECS Agent
ECS container credential provider auto-provides temp credentials
         │
         ▼
aws ecr get-login-password --region us-east-1
(same from here — ECS agent provides the credentials, flow is identical)
```

---

## 13. Verification, Debugging and Useful Commands

### 13.1 Always Verify Identity First

```bash
# Who is the CLI using right now?
aws sts get-caller-identity

# With a specific profile
aws sts get-caller-identity --profile ecr-demo-user

# Expected output for an IAM user:
# { "Arn": "arn:aws:iam::123456789012:user/ecr-demo-user" }

# Expected output for an assumed role:
# { "Arn": "arn:aws:sts::123456789012:assumed-role/ECRDemoRole/session-name" }
```

### 13.2 Verify IAM Permissions Before Using Them

```bash
# Simulate whether the user has the required ECR permission
aws iam simulate-principal-policy \
  --policy-source-arn "arn:aws:iam::123456789012:user/ecr-demo-user" \
  --action-names "ecr:GetAuthorizationToken" \
  --resource-arns "*" \
  --region us-east-1 \
  --query 'EvaluationResults[0].EvalDecision' \
  --output text
# Expected: allowed
# If "implicitDeny" or "explicitDeny": the policy is missing the action
```

### 13.3 Inspect the ECR Token

```bash
# Capture token to a variable for inspection
TOKEN=$(aws ecr get-login-password --region us-east-1 --profile ecr-demo-user)

# Check expiry (macOS uses -r instead of -d for date)
echo "$TOKEN" | base64 -d | jq '.expiration'
# 1746143600

# Convert to human-readable (Linux)
echo "$TOKEN" | base64 -d | jq '.expiration' | xargs -I{} date -d @{}
# Mon May 01 22:00:00 UTC 2026

# Validate the token directly against the registry (without docker login)
curl -s -u "AWS:$TOKEN" \
  https://123456789012.dkr.ecr.us-east-1.amazonaws.com/v2/
# {}  → token is valid
# {"errors":[{"code":"UNAUTHORIZED"}]}  → expired or invalid
```

### 13.4 Check If Docker Is Currently Logged In

```bash
# View all stored credentials
cat ~/.docker/config.json | jq '.auths | keys'

# Check a specific registry
cat ~/.docker/config.json \
  | jq '."auths"."123456789012.dkr.ecr.us-east-1.amazonaws.com"'
# null → not logged in
# {"auth": "QVNT..."} → logged in

# Log out explicitly
docker logout 123456789012.dkr.ecr.us-east-1.amazonaws.com
```

### 13.5 ECR Credential Helper — Eliminate the 12-Hour Expiry Problem

The credential helper auto-refreshes tokens on every `docker` command.
No manual re-login, no expiry failures in CI/CD pipelines.

**Install:**
```bash
# Ubuntu/Debian
sudo apt-get install amazon-ecr-credential-helper

# macOS
brew install docker-credential-helper-ecr

# Verify
docker-credential-ecr-login version
```

**Configure `~/.docker/config.json`:**
```json
{
  "credHelpers": {
    "123456789012.dkr.ecr.us-east-1.amazonaws.com": "ecr-login",
    "public.ecr.aws": "ecr-login"
  }
}
```

```
Without helper:
  Manual pipeline runs every 12 hours
  Token stored in config.json in plain text

With helper:
  Every docker pull/push → helper fetches a fresh token automatically
  Token never written to config.json (more secure)
  Always fresh — no overnight expiry failures
```

### 13.6 Raw API vs CLI Wrapper

```bash
# Raw API — shows the full response before CLI post-processing
aws ecr get-authorization-token --region us-east-1

# Output:
# {
#   "authorizationData": [{
#     "authorizationToken": "QVNT...",  ← base64("AWS:<password>")
#     "expiresAt": "2026-05-01T22:00:00+00:00",
#     "proxyEndpoint": "https://123456789012.dkr.ecr.us-east-1.amazonaws.com"
#   }]
# }

# get-login-password is a wrapper:
#   takes the authorizationToken
#   base64 decodes it → "AWS:eyJwYXls..."
#   strips the "AWS:" prefix
#   prints only the password portion
```

### 13.7 Useful Repository and Image Commands

```bash
# List all repositories
aws ecr describe-repositories --region us-east-1 \
  --query 'repositories[*].repositoryUri' --output table

# List images in a repository (from Demo 02)
aws ecr list-images --repository-name finedge/ledger-api \
  --filter tagStatus=TAGGED --output table

# ECR Public registry login (separate service — always us-east-1)
aws ecr-public get-login-password --region us-east-1 \
  | docker login --username AWS --password-stdin public.ecr.aws

# Multi-account login (no conflict — different URLs)
aws ecr get-login-password --region us-east-1 --profile dev \
  | docker login --username AWS --password-stdin \
    111122223333.dkr.ecr.us-east-1.amazonaws.com

aws ecr get-login-password --region us-east-1 --profile prod \
  | docker login --username AWS --password-stdin \
    444455556666.dkr.ecr.us-east-1.amazonaws.com
```

---

## 14. Common Errors and Fixes

| Error | Root Cause | Fix |
|---|---|---|
| `Unable to locate credentials` | Nothing found in credential chain | Run `aws configure --profile <name>` or set `AWS_ACCESS_KEY_ID` env var |
| `AccessDeniedException: not authorized to perform ecr:GetAuthorizationToken` | Identity lacks the permission | Attach a policy with `ecr:GetAuthorizationToken` on `Resource: "*"` |
| `AccessDeniedException` on EC2 with role attached | IMDS works but role's policy lacks `ecr:GetAuthorizationToken` | Attach ECRDemoPolicy to ECRDemoRole |
| `AccessDenied: sts:AssumeRole` | Two-way permission missing — either trust policy doesn't list the user, or user lacks sts:AssumeRole permission | Update role's trust policy AND attach sts:AssumeRole policy to the user |
| `401 Unauthorized` (docker login) | ECR token expired (>12 hours) or wrong registry URL | Re-run `get-login-password \| docker login`; verify account ID and region in URL |
| `no basic auth credentials` (docker pull/push) | Token expired since docker login was run | Re-authenticate with `get-login-password \| docker login` |
| `ExpiredTokenException` | Assumed role session expired (STS temp creds, 1hr default) | `rm -rf ~/.aws/cli/cache/` then re-run the command |
| `Cannot connect to Docker daemon` | Docker Engine not running | `sudo systemctl start docker` (Linux) or open Docker Desktop (macOS) |
| `Error: Cannot perform an interactive login from a non TTY device` | Missing `--password-stdin` flag | Add `--password-stdin` and pipe with `\|` |
| `WARNING! Using --password via the CLI is insecure` | Used `--password` instead of `--password-stdin` | Switch to the pipe pattern |
| `profile not found` | `--profile` value does not exist in config files | Run `aws configure --profile <name>` |
| `CannotPullContainerError: pull access denied` (ECS) | `executionRoleArn` missing or lacks ECR pull permissions | Attach `AmazonECSTaskExecutionRolePolicy` to the execution role |

---

## 15. Lessons Learned

### IAM Identity Is Not the Same as IAM Permission

Having valid credentials does not mean you can call an API. The credential
chain (Sections 3–8) handles identity. IAM policies attached to that identity
handle authorisation. These are two independent checks. IMDS successfully
delivering credentials does not mean the role can call ECR — the IAM policy
on the role must explicitly allow it. Always check both: identity (who am I?)
and permission (what can I do?).

### Role Assumption Requires Two-Way Permission — Not One

The most common local role assumption failure is missing one of the two
required permissions:

```
Side 1 (ROLE's trust policy): "I trust ecr-demo-user to assume me"
  Principal: { "AWS": "arn:aws:iam::123456789012:user/ecr-demo-user" }

Side 2 (USER's policy): "I am allowed to call sts:AssumeRole"
  Action: "sts:AssumeRole", Resource: "arn:...:role/ECRProdRole"

Missing either one → AccessDenied on AssumeRole
```

### Role Assumption Is Only Useful When the Role Has Permissions the User Does Not

If your IAM user already has ECR push/pull permissions and you assume a role
that also has ECR push/pull permissions, the assumption adds no security value.
Role assumption is meaningful only when it grants access to something the user
cannot reach directly. The canonical pattern:

```
ecr-demo-user:  ECRDevPolicy  → finedge/* only (dev repos)
ECRProdRole:    ECRProdPolicy → prod/* only    (prod repos)

User cannot push to prod/* directly → must assume ECRProdRole explicitly
→ Every prod push is audited in CloudTrail with a clear assume-role event
→ Prod access expires after 1 hour automatically
→ Revoke prod access: remove user from role's trust policy
```

If both the user and the role have identical permissions, skip role assumption —
just use the user directly.

### Shell Quoting: Closing Quote Must Be on the Same Line as the Variable

```bash
# ✅ Correct
aws iam attach-user-policy --policy-arn "$POLICY_ARN"

# ❌ Wrong — newline is embedded inside the string
aws iam attach-user-policy --policy-arn "$POLICY_ARN
"
```

When `"$VARIABLE` and the closing `"` are on separate lines, the shell
embeds a newline character inside the value. AWS rejects the ARN with:
`ValidationError: ARN arn:aws:iam::...
 is not valid`
This is a silent, hard-to-spot mistake — always keep the closing quote
on the same line as the variable.

### Scenario 2 (EC2 + IMDS) Leaves Local Config Files Unchanged

When you work on an EC2 instance using IMDS (Priority 5), all credential
resolution happens on the instance — your local `~/.aws/` files are not
touched. The instance needs no config files at all. This is easy to
overlook when checking "what state are my local files in?" between scenarios.

### Never Use `--profile` Inside ECS Containers

There are no `~/.aws/` config files inside a container. The `--profile` flag
tells the CLI to look for a named profile in those files. When the files do
not exist, the lookup fails immediately — the credential chain never reaches
Priority 6 (the container provider) because `--profile` short-circuits it.
Remove `--profile` from any AWS CLI command running inside a container.

### `--profile` Belongs on `get-login-password`, Not on `docker login`

`docker login` has no concept of AWS profiles. The profile must be on the
`get-login-password` command which fetches the token. The token is then
passed to `docker login` via the pipe — Docker just receives a password string.

### The ECR Token Is Per-Registry, Not Per-Repository

One call to `get-login-password` returns one token that covers all
repositories in one registry (account + region). You do not need separate
tokens per repository. Docker stores the token keyed by the registry URL
(which includes the account ID), so multiple accounts in the same region
have separate entries with no conflict.

### Instance Profiles Are an EC2-Only Concept

An Instance Profile is a wrapper that only EC2 understands. ECS tasks use
`taskRoleArn` directly. Lambda uses its execution role ARN directly. Only
EC2 requires the Instance Profile intermediary. When using the console to
create a role with EC2 trust, the instance profile is created automatically.
When using the CLI, you must create it explicitly before attaching it to an
instance.

### Cost Awareness: ECR Authentication and Data Transfer

```
ECR API calls (GetAuthorizationToken):
  Free — ECR API calls are not charged

ECR storage:
  First 500MB/month: free
  After: $0.10/GB/month

ECR data transfer — image push and pull:
  Push (upload to ECR):
    Free — inbound data transfer to AWS is always free

  Pull (download from ECR):
    Same region, same AZ: free
    Same region, different AZ: $0.01/GB
    Cross-region: $0.02–$0.09/GB (varies by region pair)
    To internet (outside AWS): $0.09/GB (first 10TB/month)

  In ECS: tasks in the same region as ECR = free pulls
  In CI/CD runners outside AWS (GitHub Actions, etc.):
    Each docker push = upload cost: free
    Each docker pull in a pipeline = outbound from ECR: $0.09/GB
    A 500MB image pulled 100x/month = ~$4.50/month in transfer

ECR pull-through cache (Demo 02 Step 9):
  Eliminates repeated pulls of public images from Docker Hub
  First pull: ECR fetches from source and caches (storage cost applies)
  Subsequent pulls: served from ECR cache in same region = free or minimal cost

IMDS calls (EC2):
  Free — IMDS is a local hypervisor service, not a billable API

ECS task credential endpoint (169.254.170.2):
  Free — served by ECS agent on the host, not a billable API

STS AssumeRole calls (for role assumption):
  Free — STS API calls are not charged
```

---

## 16. What's Deprecated — Do NOT Use

| Deprecated | Use Instead | Why |
|---|---|---|
| `aws ecr get-login` (CLI v1 only) | `aws ecr get-login-password` | Printed the full `docker login` command with the password visible in terminal output — security risk |
| `docker login --password <value>` | `docker login --password-stdin` | Password visible in `ps aux` and shell history |
| IMDSv1 (direct GET without session token) | IMDSv2 (PUT session token first) | Vulnerable to SSRF; disabled on most new EC2 instances |
| Access keys stored in `~/.aws/credentials` on EC2 | IAM role via Instance Profile + IMDS | Static keys on EC2 are a security violation — any instance compromise gives permanent credentials |
| Access keys in Docker images or Dockerfiles | Runtime credential injection via roles | Keys baked into images are exposed to anyone who pulls or inspects the image |
| Long-lived access keys in CI/CD environment variables | OIDC federation → IAM role assumption | Long-lived keys in CI/CD can be exposed in logs; OIDC tokens are short-lived and scoped per job |
| `--profile` inside ECS task containers | Remove `--profile` entirely | Config files do not exist in containers; credential chain handles it via Priority 6 automatically |

---
---

## What's Next

**Demo 02: Amazon ECR — Container Registry, Image Lifecycle & Security**

With your AWS CLI authenticated and your IAM identity confirmed, the next
step is setting up the container registry that every ECS demo in this series
depends on. In Demo 02 we create a private ECR repository for the
`finedge/ledger-api` application image, configure immutable tags and
enhanced vulnerability scanning, apply a production-grade lifecycle policy,
and set up pull-through cache from ECR Public.

The IAM user (`ecr-demo-user`) and the `FinEdgeECRPushPolicy` created in
Demo 01 Scenario 1 are used directly in Demo 02 to authenticate `docker push`.
