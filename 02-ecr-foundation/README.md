# Demo 02: Amazon ECR — Container Registry, Image Lifecycle & Security

## Overview

Every container running on AWS starts with an image stored somewhere. In most
companies that "somewhere" is Amazon Elastic Container Registry (ECR) — AWS's
fully managed, private container registry tightly integrated with ECS, IAM,
Inspector, and CodePipeline.

**Real-world scenario:**
You have just joined *FinEdge*, a fintech startup. The platform team is
onboarding the company's first production-grade containerised service — a
Node.js REST API called **ledger-api**. Before a single ECS task runs, you
need to:

- Stand up a private ECR repository with immutable release tags
- Prevent `v1.0.0` from ever being silently overwritten in production
- Continuously scan every pushed image for OS and application vulnerabilities
- Apply a lifecycle policy that keeps costs under control and meets audit
  retention requirements
- Set up a pull-through cache so the team never pulls base images from
  Docker Hub directly in production

**What this demo covers:**

- What ECR is and how it maps to tools you already know (Docker Hub, Harbor, Quay)
- What are ECR Registries, Repositories & the Public Gallery
- How ECR authentication works under the hood — no passwords, only IAM tokens
- Image tag immutability — what it does, why release tags must be locked
- Tag exclusion patterns — how to keep `latest` mutable while locking `v*` tags
- What a CVE is and why vulnerability scanning is critical in a container workflow
- Enhanced scanning via Amazon Inspector — OS + app dependency CVE coverage
- Lifecycle policies — three-tier strategy using the archive storage class
- Pull-through cache — proxying ECR Public through your private registry
- Least-privilege IAM — what a developer can and cannot do in a production registry
- Cost boundaries — where the Free Tier ends and how to stay inside it

---

## ECR in the Container Ecosystem — Mapping to What You Know

If you come from a Docker or open-source background, the fastest way to
understand ECR is to map it to tools you already know.

```
┌───────────────────────────┬──────────────────────────────────────────────┐
│  Open Source / Docker     │  AWS ECR Equivalent                          │
├───────────────────────────┼──────────────────────────────────────────────┤
│  Docker Hub               │  ECR Public Gallery (public.ecr.aws)         │
│  · public image hosting   │  · public image hosting — AWS-maintained     │
│  · rate limited pulls     │  · no rate limits within AWS                 │
│  · free for public repos  │  · free to pull from within AWS              │
├───────────────────────────┼──────────────────────────────────────────────┤
│  Docker Hub private repo  │  ECR Private Registry                        │
│  · username/password auth │  · IAM token auth (no static passwords)      │
│  · manual tag retention   │  · lifecycle policies (auto cleanup)         │
│  · no native CVE scan     │  · enhanced scanning via Inspector            │
├───────────────────────────┼──────────────────────────────────────────────┤
│  Harbor / Quay.io         │  ECR Private Registry                        │
│  · self-managed registry  │  · fully managed, no servers to maintain     │
│  · RBAC via local users   │  · RBAC via IAM roles and policies           │
│  · Trivy / Clair scanning │  · Inspector2 scanning (OS + app packages)   │
│  · tag immutability rule  │  · tag immutability at repository level      │
├───────────────────────────┼──────────────────────────────────────────────┤
│  Nexus / Artifactory      │  ECR + pull-through cache                    │
│  · proxy upstream repos   │  · pull-through from ECR Public, Docker Hub  │
│  · cache upstream images  │  · caches upstream image locally in ECR      │
│  · single egress point    │  · single IAM-controlled egress point        │
├───────────────────────────┼──────────────────────────────────────────────┤
│  docker login (username)  │  aws ecr get-login-password (IAM token)      │
│  · static password        │  · 12-hour rotating token                    │
│  · stored in credentials  │  · derived from IAM identity (no storage)    │
├───────────────────────────┼──────────────────────────────────────────────┤
│  Hub retention policy     │  ECR lifecycle policy                        │
│  · keep last N tags       │  · keep N, age-based, pull-time-based rules  │
│  · delete old images      │  · expire (delete) or archive                │
└───────────────────────────┴──────────────────────────────────────────────┘
```

### Three Critical Differences from Docker Hub

**1. Authentication — No Passwords**

```
Docker Hub:
  docker login -u myuser -p mypassword
  · Static credential — never expires until you rotate it
  · Stored in ~/.docker/config.json in plain base64
  · Leaked credential = permanent registry access until manually revoked

ECR:
  aws ecr get-login-password | docker login --username AWS --password-stdin <uri>
  · Token derived from IAM identity — expires in 12 hours automatically
  · No password stored — token generated fresh each time
  · Revoke access instantly by removing IAM permissions
  · Every token use logged in AWS CloudTrail
```

**2. Vulnerability Scanning — Depth of Coverage**

```
Docker Hub free tier:
  Basic scanning on push (limited CVE database)
  OS packages only

ECR Enhanced Scanning (Inspector2):
  OS packages: apt/yum/apk installed packages (like Clair)
  Application packages: Node.js, Python pip, Java Maven/Gradle,
                        Ruby gems, Go binaries, Rust crates
  Continuous: re-scans existing images when new CVEs are published
  EventBridge events: automate responses to new findings
```

**3. Storage Cost Model**

```
Docker Hub: flat subscription per seat
ECR:        $0.10/GB/month standard storage
            Significantly lower price for archive storage class
            First 500MB/month free (Free Tier)
            → lifecycle policies are critical for cost control
```

---
## ECR Registries, Repositories & the Public Gallery


### ECR — Three Distinct Contexts

Before working with ECR it is essential to understand three things that
people commonly confuse with each other:

```
┌─────────────────────────────────────────────────────────────────────┐
│  1. Registry          The top-level endpoint (one per account/region)│
│                       Where you authenticate to with docker login    │
├─────────────────────────────────────────────────────────────────────┤
│  2. Repository        A named collection of images within a registry │
│                       Where you push and pull specific images        │
├─────────────────────────────────────────────────────────────────────┤
│  3. Public Gallery    A browseable web portal of all public repos    │
│                       gallery.ecr.aws — like Docker Hub's website   │
└─────────────────────────────────────────────────────────────────────┘

Relationship:
  Registry  1 ──► contains many ──► Repositories
  Repository 1 ──► contains many ──► Image tags (v1.0.0, latest, ...)
  Public Gallery ──► indexes all ──► Public registries from all accounts
```

AWS provides **two separate ECR services** — each with its own registry,
its own API, its own CLI subcommand, and its own URL structure:

```
┌─────────────────────────────────────────────────────────────────────┐
│  ECR Private                   │  ECR Public                        │
│  (Amazon ECR)                  │  (Amazon ECR Public)               │
├────────────────────────────────┼────────────────────────────────────┤
│  aws ecr ...                   │  aws ecr-public ...                │
│  (different CLI subcommand)    │  (note the hyphen)                 │
├────────────────────────────────┼────────────────────────────────────┤
│  Per account, per region       │  Per account, global (us-east-1)  │
│  One private registry per      │  One public registry per           │
│  account per region            │  account (global, not regional)    │
└────────────────────────────────┴────────────────────────────────────┘
```


### Registry vs Repository — The Hierarchy

```
REGISTRY (the house)
│  One per AWS account per region (private)
│  One per AWS account globally (public)
│  You authenticate to the registry, not to individual repositories
│
└── REPOSITORY (rooms in the house)
    │  Many per registry — each holds one image family
    │  finedge/ledger-api   ← all versions of one service
    │  finedge/auth-api     ← all versions of another service
    │  tools/nginx-proxy    ← internal tooling
    │
    └── IMAGE TAG (the contents of each room)
           v1.0.0    → sha256:abc123...  (immutable digest)
           v1.0.1    → sha256:def456...  (immutable digest)
           latest    → sha256:def456...  (mutable, same as v1.0.1)
```

**Real-world analogy:**

```
Registry     = A post office building
Repository   = A named mailbox in that building (e.g. "finedge/ledger-api")
Image tag    = A specific letter in that mailbox (e.g. "v1.0.0")
Image digest = The fingerprint of that letter's contents (sha256:...)

docker login → authenticate at the post office entrance
docker push  → deposit a letter in a specific mailbox
docker pull  → retrieve a specific letter from a mailbox
```


### Private Registry

The URL for your default private registry is `https://aws_account_id.dkr.ecr.region.amazonaws.com`. By default, your account has read and write access to the repositories in your private registry. However, users require permissions to make calls to the Amazon ECR APIs and to push or pull images.

#### Private Registry URL Structure

```
165015980598 . dkr . ecr . us-east-1 . amazonaws.com
└─────┬──────┘  └─┬─┘  └─┬─┘  └───┬───┘  └────┬────┘
      │           │      │         │             │
   Account ID    ECR   Service  Region        AWS domain
   (unique per   type  name     where the     (constant)
    account)                    registry
                                lives
```

**Key properties:**
- One private registry per AWS account **per region**
- Account `165015980598` in `us-east-1` has a different registry URL than
  the same account in `eu-west-1`
- You authenticate once to the registry with `docker login` — all repositories
  in that registry are accessible (subject to IAM policy)
- Authentication required for both push and pull
- Supports: lifecycle policies, tag immutability, enhanced scanning,
  replication, VPC endpoints

**Full image URI breakdown:**

```
165015980598.dkr.ecr.us-east-1.amazonaws.com / finedge/ledger-api : v1.0.0
└──────────────────────────────────────────┘   └────────────────┘   └─────┘
                 Registry                           Repository        Tag

The / separates registry from repository
The : separates repository from tag
The repository name can contain slashes (namespacing): finedge/ledger-api
```


### Public Registry

A default alias is assigned to your public registry after creating your first public repository. A custom alias can be requested in the public registry settings in the Amazon ECR console. Each repository you create in your public registry is available publicly in the Amazon ECR Public Gallery.

#### What Is a Registry Alias?

Unlike private registries (which use your account ID), public registries
use a human-readable **alias** to identify you in the URL:

```
Default alias:  p7n4g8f0    (auto-assigned random string, cannot change)
Custom alias:   finedge     (requested in console, subject to availability)

The alias replaces the account ID in the public registry URL:

Private:  165015980598.dkr.ecr.us-east-1.amazonaws.com/finedge/ledger-api
Public:   public.ecr.aws/finedge/ledger-api
                          └─────┘
                          Your alias (not your account ID)
```

#### Public Registry URL Structure

```
public.ecr.aws / finedge / ledger-api : v1.0.0
└─────┬───────┘  └──┬───┘  └────┬───┘   └─────┘
      │             │           │           │
  Fixed endpoint  Registry   Repository    Tag
  (all public     alias      name
   registries     (custom
   use this)      or default)
```

**Key properties:**
- One public registry per AWS account — **global**, not regional
- All public repositories hosted in `us-east-1` internally (regardless of your
  account's primary region)
- Pull authentication: not required (anonymous pulls work)
- Push authentication: required (must use `aws ecr-public get-login-password --region us-east-1`)
- **Always use `--region us-east-1`** for the `ecr-public` CLI commands regardless
  of your deployment region — ECR Public is a global service hosted in us-east-1



### ECR Public Gallery

Amazon ECR Public Gallery is a website that allows anyone to browse and search for public container images, view developer-provided details, and see pull commands.

```
Web portal:   https://gallery.ecr.aws
Purpose:      Browse and search public container images from all publishers
Access:       Anyone — no AWS account needed to browse or pull

The Gallery is the WEBSITE (human-readable portal)
public.ecr.aws is the REGISTRY ENDPOINT (machine-readable pull endpoint)

They are two interfaces to the same underlying data:
  Gallery URL:  https://gallery.ecr.aws/finedge/ledger-api
  Pull URI:     public.ecr.aws/finedge/ledger-api:v1.0.0
                └──────────────────────────────────────────┘
                   same repo, different access method
```

**What you see in the Gallery for each repository:**
- Repository description and README (you provide this when creating the repo)
- Available tags and image sizes
- Pull command shown directly on the page
- Operating system and architecture information
- Stars and pull count statistics

**Examples of well-known images in the Gallery:**
```
public.ecr.aws/docker/library/node:22-alpine      ← Node.js official
public.ecr.aws/docker/library/nginx:1.27          ← nginx official
public.ecr.aws/docker/library/python:3.12-alpine  ← Python official
public.ecr.aws/amazonlinux/amazonlinux:2023        ← Amazon Linux
public.ecr.aws/aws-observability/aws-otel-collector:latest ← AWS OTel
public.ecr.aws/datadog/agent:latest               ← Datadog agent
```

These are the same images Docker Hub hosts — mirrored to ECR Public by AWS
and maintained as first-class images with no rate limits.



### The Three ECR Contexts Side by Side

```
┌──────────────────┬────────────────────┬─────────────────┬───────────────────┐
│                  │  Private Registry  │  Public Registry │  Public Gallery   │
├──────────────────┼────────────────────┼─────────────────┼───────────────────┤
│ What it is       │ Secured image store│ Open image store │ Web browse portal │
│ for your account │ for your account   │ for your account │ for all accounts  │
├──────────────────┼────────────────────┼─────────────────┼───────────────────┤
│ URL / endpoint   │ <acct>.dkr.ecr.    │ public.ecr.aws  │ gallery.ecr.aws   │
│                  │ <region>.           │ /<alias>/       │ /<alias>/         │
│                  │ amazonaws.com/      │ <repo>:<tag>    │ <repo>            │
├──────────────────┼────────────────────┼─────────────────┼───────────────────┤
│ Scope            │ Per account        │ Per account      │ All accounts      │
│                  │ Per region         │ Global (one)     │ Global            │
├──────────────────┼────────────────────┼─────────────────┼───────────────────┤
│ Pull auth        │ Required (IAM)     │ Not required     │ No pull here      │
│                  │                    │ (anonymous ok)   │ (browse only)     │
├──────────────────┼────────────────────┼─────────────────┼───────────────────┤
│ Push auth        │ Required (IAM)     │ Required (IAM    │ N/A               │
│                  │                    │ + us-east-1)     │                   │
├──────────────────┼────────────────────┼─────────────────┼───────────────────┤
│ CLI subcommand   │ aws ecr ...        │ aws ecr-public ..│ N/A (web browser) │
├──────────────────┼────────────────────┼─────────────────┼───────────────────┤
│ Lifecycle policy │ ✅ Full support    │ ❌ Not supported │ N/A               │
├──────────────────┼────────────────────┼─────────────────┼───────────────────┤
│ Tag immutability │ ✅                 │ ❌              │ N/A               │
├──────────────────┼────────────────────┼─────────────────┼───────────────────┤
│ Vulnerability    │ ✅ Inspector2      │ ❌              │ N/A               │
│ scanning         │                    │                  │                   │
├──────────────────┼────────────────────┼─────────────────┼───────────────────┤
│ Replication      │ ✅ Cross-region    │ ❌              │ N/A               │
│                  │ Cross-account      │                  │                   │
├──────────────────┼────────────────────┼─────────────────┼───────────────────┤
│ VPC endpoints    │ ✅                 │ ❌              │ N/A               │
├──────────────────┼────────────────────┼─────────────────┼───────────────────┤
│ Storage cost     │ $0.10/GB/month     │ $0.10/GB/month  │ N/A               │
│                  │ First 500MB free   │ First 50GB free  │                   │
├──────────────────┼────────────────────┼─────────────────┼───────────────────┤
│ Data transfer    │ $0.09/GB to        │ Free worldwide   │ N/A               │
│ (pull)           │ internet           │ (no charge)      │                   │
├──────────────────┼────────────────────┼─────────────────┼───────────────────┤
│ Use for          │ Your app images    │ Open-source tools│ Discovering public │
│                  │ Internal images    │ you publish      │ base images       │
│                  │ Anything private   │ Base images you  │                   │
│                  │                    │ share publicly   │                   │
└──────────────────┴────────────────────┴─────────────────┴───────────────────┘
```


### URL Anatomy — All Formats

#### Private Registry Image URI

```
165015980598 . dkr.ecr . us-east-1 . amazonaws.com / finedge/ledger-api : v1.0.0
└─────┬──────┘  └──┬──┘   └───┬───┘  └─────┬──────┘  └──────┬─────────┘  └──┬───┘
  Account ID   Service  Region    AWS domain  Repository name   Image tag
               + type             (constant)  (can have /       (v1.0.0,
               (dkr.ecr)          for all     for namespacing)  latest,
                                  private                       sha256:...)
                                  registries)

Components:
  Registry endpoint:   165015980598.dkr.ecr.us-east-1.amazonaws.com
  Repository:          finedge/ledger-api
  Full image URI:      <registry>/<repository>:<tag>
  Image by digest:     <registry>/<repository>@sha256:<hash>
```

#### Public Registry Image URI

```
public.ecr.aws / finedge / ledger-api : v1.0.0
└─────┬────────┘  └──┬───┘  └────┬───┘   └──┬───┘
  Fixed endpoint  Registry  Repo name     Tag
  (all public     alias     (no extra     (same as
   registries)   (custom    namespace     private)
                 or default  slash needed
                 random)     for public)

Components:
  Registry endpoint:   public.ecr.aws
  Alias:               finedge  (your account's alias)
  Repository:          ledger-api
  Full image URI:      public.ecr.aws/<alias>/<repository>:<tag>
```

#### Public Gallery Web URL

```
https:// gallery.ecr.aws / finedge / ledger-api
         └──────┬────────┘  └──┬───┘  └────┬───┘
           Web portal      Alias       Repository
           (HTTPS browser  (same as    (no tag — shows
            access)        pull URI)    all tags on page)
```

### Pull-Through Cache URI (This Demo, Step 9)

```
165015980598.dkr.ecr.us-east-1.amazonaws.com / ecr-public / nginx/nginx : 1.27
└───────────────────────────────────────────┘   └────┬────┘  └────┬────┘   └─┬─┘
              Your private registry                  │       Upstream    Upstream
              (where the cache lives)           Cache prefix   repo       tag
                                                (set during
                                                 rule creation)

How it resolves:
  Your private registry                           Upstream source
  .../ecr-public/nginx/nginx:1.27    ──────►    public.ecr.aws/nginx/nginx:1.27
```


### Types of Container Registries in the Ecosystem

When you see registry mentioned in documentation or job descriptions,
it can mean different things. Here is the complete landscape:

```
┌─────────────────────────────────────────────────────────────────────┐
│  CLOUD-MANAGED REGISTRIES (fully managed, no infrastructure)        │
├─────────────────────────────────────────────────────────────────────┤
│  AWS ECR Private     → aws ecr ...         → <acct>.dkr.ecr...     │
│  AWS ECR Public      → aws ecr-public ...  → public.ecr.aws/...    │
│  Docker Hub          → docker login        → docker.io/<user>/...  │
│  GitHub GHCR         → docker login ghcr   → ghcr.io/<org>/...     │
│  Google Artifact Reg → gcloud auth         → <region>-docker.pkg.. │
│  Azure Container Reg → az acr login        → <name>.azurecr.io/... │
└─────────────────────────────────────────────────────────────────────┘

┌─────────────────────────────────────────────────────────────────────┐
│  SELF-HOSTED REGISTRIES (you operate the infrastructure)            │
├─────────────────────────────────────────────────────────────────────┤
│  Harbor              → docker login <host> → <your-domain>/...     │
│  Quay.io (self-host) → docker login <host> → <your-domain>/...     │
│  Docker Registry v2  → docker login <host> → <your-domain>/...     │
│  Nexus Repository    → docker login <host> → <your-domain>/...     │
│  JFrog Artifactory   → docker login <host> → <your-domain>/...     │
└─────────────────────────────────────────────────────────────────────┘

┌─────────────────────────────────────────────────────────────────────┐
│  UNIVERSAL ARTIFACT STORES (images + packages + binaries)           │
├─────────────────────────────────────────────────────────────────────┤
│  Nexus Repository    → Maven, npm, PyPI, Docker, Helm, raw          │
│  JFrog Artifactory   → Maven, npm, PyPI, Docker, Helm, Go, Conda   │
│  AWS CodeArtifact    → Maven, npm, PyPI, NuGet (NOT Docker images) │
└─────────────────────────────────────────────────────────────────────┘
```

**In this demo series:** ECR Private is the registry for all application images.
ECR Public is the source of base images (via pull-through cache).
We never push to ECR Public — only pull from it.



### When to Use Private vs Public ECR Repository

```
Use ECR PRIVATE repository when:
  · Your application code — never expose internally-built images publicly
  · Images contain dependencies that imply proprietary code
  · Images contain configuration, certificates, or embedded secrets
    (though secrets should never be in images — but sometimes are)
  · Compliance requires all images to stay within your account boundary
  · You need lifecycle policies, tag immutability, or enhanced scanning
  · You need VPC endpoints (private network access, no internet)

  In This Demo: finedge/ledger-api → private (application code is private)

Use ECR PUBLIC repository when:
  · Open-source tools your team maintains and wants to share with the community
  · Base images you build on top of and want others to benefit from
  · Public AWS-compatible tooling (monitoring agents, log shippers, utilities)
  · Cost benefit: first 50 GB/month storage is free (vs 500 MB for private)
                  data transfer is free worldwide (vs $0.09/GB for private)

  Example: a company that builds a popular open-source database publishes
           their official container image to ECR Public so anyone can pull it

In This Demo: we PULL from ECR Public (base images), we do NOT publish to it
```


### Authenticating to Each Registry Type

```
Private ECR registry:

  # Authenticate (required for both push and pull)
  aws ecr get-login-password --region us-east-1 \
    | docker login --username AWS --password-stdin \
      165015980598.dkr.ecr.us-east-1.amazonaws.com

  # Push
  docker push 165015980598.dkr.ecr.us-east-1.amazonaws.com/finedge/ledger-api:v1.0.0

  # Pull
  docker pull 165015980598.dkr.ecr.us-east-1.amazonaws.com/finedge/ledger-api:v1.0.0

─────────────────────────────────────────────────────────────────────

Public ECR registry:

  # Authenticate for PUSH (always us-east-1 regardless of your region)
  aws ecr-public get-login-password --region us-east-1 \
    | docker login --username AWS --password-stdin public.ecr.aws
  #                                                └───────────┘
  #                                    Note: public.ecr.aws not <acct>...

  # Push (to your own public repo)
  docker push public.ecr.aws/finedge/ledger-api:v1.0.0

  # Pull (no authentication needed — anonymous pull works)
  docker pull public.ecr.aws/docker/library/node:22-alpine

─────────────────────────────────────────────────────────────────────

Key differences in authentication commands:

  Private: aws ecr           (subcommand: ecr)
  Public:  aws ecr-public    (subcommand: ecr-public — note hyphen)

  Private: --region <your-region>      (us-east-1, eu-west-1, etc.)
  Public:  --region us-east-1          (always us-east-1 — global service)

  Private: password-stdin <acct>.dkr.ecr.<region>.amazonaws.com
  Public:  password-stdin public.ecr.aws
```


### How Pull-Through Cache Connects Private and Public

In This Demo, Step 9 we configure pull-through cache — this is where private
and public registries connect in a practical way:

```
Without pull-through cache:
  ECS task definition → image: public.ecr.aws/docker/library/node:22-alpine
  Each ECS task pulls directly from public.ecr.aws
  No control, no audit trail, no local caching

With pull-through cache:
  ECS task definition → image: <private-registry>/ecr-public/docker/library/node:22-alpine
  First pull: your private ECR fetches from public.ecr.aws and caches it
  Subsequent pulls: served directly from your private ECR
  Your lifecycle policy controls how long the cached image is kept
  CloudTrail logs every pull through your private registry

The pull-through cache makes a public image behave like a private image:
  · IAM-controlled access
  · Same private registry URL pattern
  · Subject to your lifecycle policies
  · Audited via CloudTrail
  · No external dependency after first pull
  · No Docker Hub rate limits
```


### Summary — The Three Things to Always Know

```
Before any ECR operation, answer these three questions:

1. Which registry type?
   Private → <acct>.dkr.ecr.<region>.amazonaws.com
   Public  → public.ecr.aws

2. Which CLI subcommand?
   Private → aws ecr ...
   Public  → aws ecr-public ...   (always --region us-east-1)

3. Is authentication required?
   Private → always (for both push and pull)
   Public  → push: yes / pull: no (anonymous pull works)
```

---


## How ECR Authentication Works — Under the Hood

Understanding this mechanism prevents the most common ECR mistakes and helps
you understand why CI/CD pipelines work the way they do.

**Note:** For more in depth details on how AWS CLI Authentication works and how Docker to ECR authentication works , Refer  ['01-aws-cli-auth-guide'](../01-aws-cli-auth-guide/README.md)

### The Token Exchange Flow

```
Step 1: You run: aws ecr get-login-password

  Your machine                     AWS
  ─────────────────────────────────────────────────────────
  AWS CLI reads your IAM identity
  (from ~/.aws/credentials or instance role)
          │
          │  GetAuthorizationToken API call
          ├──────────────────────────────────────────────►
          │                              AWS STS validates
          │                              your IAM identity
          │◄─────────────────────────────────────────────
          │  Returns: base64(AWS:token)
          │  Valid for: 12 hours
          │  Scoped to: your account + region

Step 2: You pipe it to docker login

  docker login --username AWS --password-stdin <ecr-uri>
          │
          │  Docker stores the token in:
          │  ~/.docker/config.json
          │  (base64 encoded — NOT encrypted)
          │
          │  Token format: AWS:<random-string>

Step 3: docker push / docker pull

  Docker reads the stored token
  Sends it as HTTP Basic Auth header to ECR
  ECR validates the token is still within 12-hour window
  ECR checks IAM permissions for the action
  Push/pull succeeds or fails based on both checks
```

### Why `--username AWS` Is Always the Literal String "AWS"

```
docker login --username AWS --password-stdin <ecr-uri>
                      ^^^
This is not a username — it is a required literal string.
ECR ignores the username entirely and validates only the password (token).
The username "AWS" is the convention required by the Docker client protocol
to trigger the token-based auth path.

Common mistake: using your AWS account ID or IAM username here.
Neither works. It must be exactly "AWS".
```

### Token Scope — What One Token Can Access

```
One token covers: ALL repositories in ONE region in ONE account

  Token from us-east-1 → works for all repos in that account's us-east-1
  Same token in us-west-2 → does NOT work (different region endpoint)
  Different account → get a separate token from that account
```


### Authentication in CI/CD Pipelines

```
Wrong approach (never do this):
  Store AWS_ACCESS_KEY_ID + AWS_SECRET_ACCESS_KEY as CI secrets
  Rotate manually, risk of exposure in logs, can't be audited per-run

Correct approach — depends on CI platform:
  GitHub Actions → OIDC federation → assume IAM role → no long-lived keys
  AWS CodeBuild  → IAM service role attached to the build project
  ECS task       → IAM task role, agent fetches token from IMDS

  Common pattern in all cases:
    aws ecr get-login-password --region $REGION \
      | docker login --username AWS --password-stdin $REGISTRY
    docker build -t $IMAGE .
    docker push $IMAGE
```
---

## Multi-Account ECR Authentication — Tokens, Conflicts, and the Production Pattern

This is one of the most misunderstood areas of ECR in team environments.
Understanding it correctly prevents hours of debugging in CI/CD pipelines
and cross-account ECS deployments.

### How Multi-Account Tokens Work

Each `aws ecr get-login-password` call generates a token specific to two
things: the **IAM identity** that called it, and the **registry** (Account ID)
it belongs to.

```
Dev account token:
  Caller:   arn:aws:iam::111122223333:user/dev-deployer
  Valid for: 111122223333.dkr.ecr.us-east-1.amazonaws.com
  TTL:      12 hours
  Cannot access: 444455556666.dkr.ecr.us-east-1.amazonaws.com (Prod)

Prod account token:
  Caller:   arn:aws:iam::444455556666:role/prod-deployer
  Valid for: 444455556666.dkr.ecr.us-east-1.amazonaws.com
  TTL:      12 hours
  Cannot access: 111122223333.dkr.ecr.us-east-1.amazonaws.com (Dev)
```

### No Token Conflict — Because the Account ID Is in the URL

A common concern is whether two simultaneous `docker login` calls overwrite
each other in `~/.docker/config.json`. They do not — because the full
registry URL includes the Account ID, Docker stores them as separate entries:

```
~/.docker/config.json after logging into both accounts:

{
  "auths": {
    "111122223333.dkr.ecr.us-east-1.amazonaws.com": { "auth": "token-dev..." },
    "444455556666.dkr.ecr.us-east-1.amazonaws.com": { "auth": "token-prod..." }
  }
}

Docker matches the token to the registry URL on every push/pull.
The two entries coexist — no overwrite, no conflict.
```

> **Where conflict CAN happen:** if you run `docker login` for the same
> account twice with different IAM identities (e.g. a dev role then an admin
> role, both in account `111122223333`). The second call overwrites the first
> because the registry URL key is identical. Always check which identity
> is active with `aws sts get-caller-identity` before authenticating.

### Logging Into Multiple Accounts Locally (AWS CLI profiles)

Configure a named profile per account in `~/.aws/config` and reference it
with `--profile` on each authentication call:

```
~/.aws/config — option 1: long-lived access keys (simplest for local dev)

[profile dev]
aws_access_key_id     = AKIA...DEV
aws_secret_access_key = ...
region                = us-east-1

[profile prod]
aws_access_key_id     = AKIA...PROD
aws_secret_access_key = ...
region                = us-east-1


~/.aws/config — option 2: role assumption (recommended, no long-lived keys)

[profile dev]
role_arn       = arn:aws:iam::111122223333:role/deployer-role
source_profile = default
region         = us-east-1

[profile prod]
role_arn       = arn:aws:iam::444455556666:role/deployer-role
source_profile = default
region         = us-east-1
```

With either option, the `--profile` flag is all you need on every command:

```bash
# Login to Dev account
aws ecr get-login-password --region us-east-1 --profile dev \
  | docker login --username AWS --password-stdin \
    111122223333.dkr.ecr.us-east-1.amazonaws.com

# Login to Prod account
aws ecr get-login-password --region us-east-1 --profile prod \
  | docker login --username AWS --password-stdin \
    444455556666.dkr.ecr.us-east-1.amazonaws.com

# Both tokens now stored in ~/.docker/config.json under separate keys.
# docker push/pull automatically uses the correct token per registry URL.
```

> **`--profile` is the standard AWS CLI way to switch between accounts**
> — no third-party tools needed. With role assumption (option 2), the CLI
> automatically calls `sts:AssumeRole` and uses temporary credentials.
> No long-lived access keys are stored for the prod profile.

### The Production Pattern — Cross-Account ECR with ECS

In real corporate environments, teams rarely dual-login from a local machine
to manage multiple accounts. The standard pattern is a **centralised registry**
with cross-account IAM permissions:

```
┌─────────────────────────────────────────────────────────────────┐
│  Shared Services Account (999900001111)                         │
│                                                                 │
│  ECR Repository: shared/ledger-api                              │
│                                                                 │
│  ECR Repository Policy (grants cross-account pull):            │
│    Allow: ecr:BatchGetImage                                     │
│            ecr:GetDownloadUrlForLayer                           │
│    Principal:                                                   │
│      arn:aws:iam::111122223333:role/ecs-task-exec-role (Dev)    │
│      arn:aws:iam::444455556666:role/ecs-task-exec-role (Prod)   │
└──────────────────────────┬──────────────────────────────────────┘
                           │  cross-account pull (no local login)
              ┌────────────┴────────────┐
              ▼                         ▼
┌─────────────────────┐     ┌──────────────────────┐
│  Dev Account        │     │  Prod Account         │
│  111122223333       │     │  444455556666         │
│                     │     │                       │
│  ECS Task Execution │     │  ECS Task Execution   │
│  Role assumes pull  │     │  Role assumes pull    │
│  from Shared ECR    │     │  from Shared ECR      │
│                     │     │                       │
│  Task definition:   │     │  Task definition:     │
│  image: 9999...     │     │  image: 9999...       │
│  /shared/ledger-api │     │  /shared/ledger-api   │
└─────────────────────┘     └──────────────────────┘
```

**How it works:**
1. Images are built and pushed once — to the Shared Services ECR
2. The ECR repository policy in Shared Services explicitly allows the
   ECS Task Execution Roles from Dev and Prod to pull
3. ECS tasks reference the Shared Services image URI in their task definitions
4. The task execution role handles the cross-account pull automatically —
   no credentials needed on the task, no local login involved at all

This pattern gives you:
- One source of truth for images — no duplication across accounts
- IAM-controlled access per account per repository
- No developer machine in the pull path for deployed workloads

### Summary

| Scenario | Behaviour |
|---|---|
| Two accounts, same region | Different URLs → stored separately in Docker config → no conflict |
| Same account, two IAM identities | Same URL → second login overwrites first → check identity first |
| Multiple accounts locally | Use `--profile dev` and `--profile prod` per command |
| ECS pulling from another account | No local login needed — ECR repo policy + task execution role handles it |
| Token expiry in CI/CD | Always re-authenticate at the top of every pipeline run — never reuse |


---

## Image Tag Immutability — Why Release Tags Must Be Locked

### The Problem Without Immutability

```
Without tag immutability:

  Day 1:  docker push my-repo:v1.0.0
          → ECR stores image digest sha256:abc123
          → Production ECS task definition references :v1.0.0
          → sha256:abc123 is running in production

  Day 2:  Developer fixes a bug, forgets to bump version
          docker push my-repo:v1.0.0   ← same tag, different code!
          → ECR silently overwrites: tag :v1.0.0 now points to sha256:def456
          → Production task definition still says :v1.0.0
          → Next ECS task restart pulls sha256:def456 (the overwrite)
          → Production is now running different code than what was tested
          → No error, no warning, no audit trail — silent change

This is why audit teams and security teams mandate immutable tags.
"v1.0.0 means exactly one thing, forever" is a compliance requirement
in regulated industries.
```

### How Immutability Enforcement Works

```
With IMMUTABLE set on the repository:

  First push of :v1.0.0 → succeeds, tag locked to sha256:abc123

  Second push of :v1.0.0 → ECR returns:
    Error: "denied: Tag v1.0.0 cannot be overwritten because the
           repository is immutable."

  Result:
    :v1.0.0 = sha256:abc123  — forever, guaranteed
    Audit trail: one tag, one digest, one image, one deployment history
```

### Tag Exclusion Patterns — Mutable `latest`, Immutable Releases (July 2025)

```
The problem before exclusion patterns:
  IMMUTABLE = ALL tags locked
  → docker push my-repo:latest would fail
  → Developers couldn't use :latest for local builds and testing

The solution — exclusion patterns:
  IMMUTABLE on the repository (default for all tags)
  + Mutable tag exclusion: "latest" (this tag is allowed to be overwritten)

Result:
  my-repo:v1.0.0  → IMMUTABLE (locked forever on first push)
  my-repo:v1.0.1  → IMMUTABLE (locked forever on first push)
  my-repo:latest  → MUTABLE   (can be overwritten — dev convenience)

Rule: Add "latest" to exclusion patterns
      Add any other mutable tags your team uses (e.g. "dev", "staging")
      Never add version tags (v*, 1.*, release-*) to exclusion patterns
```

---

## Enhanced Scanning — CVE Coverage Under the Hood

### Basic vs Enhanced Scanning

```
┌─────────────────────┬───────────────────────────┬───────────────────────────┐
│                     │  Basic Scanning           │  Enhanced Scanning        │
├─────────────────────┼───────────────────────────┼───────────────────────────┤
│ Engine              │ Open-source Clair project │ Amazon Inspector v2       │
│ OS packages         │ ✅ apt, yum, apk          │ ✅ apt, yum, apk         │
│ App packages        │ ❌                        │ ✅ Node.js, Python pip,  │
│                     │                           │    Java Maven/Gradle,     │
│                     │                           │    Ruby gems, Go, Rust    │
│ Scan trigger        │ On push only              │ On push + continuous      │
│ Continuous rescan   │ ❌ (manual max 1/24h)     │ ✅ (when new CVE added)  │
│ Findings output     │ ECR console only          │ Inspector + EventBridge   │
│ AWS Security Hub    │ ❌                        │ ✅ automatic integration │
│ Cost                │ Free                      │ ~$0.11/image/month*       │
│                     │                           │ *first 30 days free trial │
└─────────────────────┴───────────────────────────┴───────────────────────────┘
```

### Why Application Package Scanning Matters

```
Real-world example — Log4Shell (CVE-2021-44228):

  Basic scanning (OS only):
    OS packages: no Log4j found (it's a Java library, not an OS package)
    Result: "no vulnerabilities" ← WRONG — the image IS vulnerable

  Enhanced scanning (OS + app packages):
    App packages: log4j-core-2.14.1.jar found in Maven dependencies
    Result: CRITICAL: CVE-2021-44228 — Log4Shell remote code execution
    Action: Rebuild with log4j-core 2.17.1

Most modern CVEs live in application dependencies, not OS packages.
Enhanced scanning is the only way to catch them in your registry.
```

### How Continuous Scanning Works

```
Event timeline after enabling continuous scanning:

  Day 1:  docker push my-repo:v1.0.0
          → Inspector scans image immediately on push
          → Status: 0 critical findings

  Day 30: New CVE published: CVE-2026-XXXXX affects express 4.18.x
          → Inspector's CVE database updated
          → Inspector automatically re-scans all monitored images
          → Status: 1 HIGH finding — even though no new push occurred
          → EventBridge event fires: new finding on v1.0.0

  Day 31: You see the finding in the ECR console
          → Rebuild with express 4.21.2
          → Push v1.0.1 — clean scan
```

> **Re-scan duration (May 2025 update):** By default, Inspector monitors
> images for 14 days after last pull or last push (whichever is later).
> Images older than 14 days with no pulls move to `INACTIVE` scan status.
> For long-lived release images, this means older versions eventually stop
> being re-scanned — which is intentional. Configure re-scan duration in
> Inspector console under General settings → ECR scanning settings.

---

## What Is a CVE and Why Does It Matter for Container Images?

### CVE — Common Vulnerabilities and Exposures

A **CVE** (Common Vulnerabilities and Exposures) is a publicly disclosed
security flaw in a piece of software — a bug that an attacker can exploit
to cause harm. Every CVE gets a unique ID (e.g. `CVE-2021-44228`), a
severity rating, and a description of what is vulnerable and how.

```
CVE anatomy:
  CVE-2021-44228
  │   │    │
  │   │    └── Sequence number (44228th CVE recorded that year)
  │   └─────── Year it was published (2021)
  └─────────── Common Vulnerabilities and Exposures prefix

Severity ratings (CVSS score 0–10):
  CRITICAL  9.0–10.0  → Remotely exploitable, no user interaction needed
  HIGH      7.0–8.9   → Serious risk, likely exploitable
  MEDIUM    4.0–6.9   → Exploitable but requires conditions
  LOW       0.1–3.9   → Minimal impact
  INFO      0.0       → Informational — no direct risk
```

### Why Container Images Are a CVE Risk

```
A container image contains:
  ├── OS layer (Alpine, Debian, Ubuntu)
  │     └── System libraries: openssl, libssl, musl-libc...
  │         These are known CVE targets — actively discovered
  │
  └── Application layer (your code + dependencies)
        └── Node.js packages: express, axios, lodash...
            Python packages: requests, flask, django...
            Java jars: log4j-core, jackson-databind...
            These are frequently found vulnerable

Your image is a snapshot in time.
The OS and packages inside it were safe when you built it.
New CVEs are published daily — an image safe today may be
vulnerable tomorrow without rebuilding.
```

### The Real-World Example — Log4Shell

```
Log4Shell (CVE-2021-44228) — CVSS 10.0 CRITICAL:

  Affected: log4j-core 2.0 to 2.14.1 (Java logging library)
  Impact:   Remote code execution — attacker runs any command on your server
  Fix:      Upgrade to log4j-core 2.17.1

  Without app-level scanning (basic scanning):
    OS packages: no Log4j found (it's a Java library, not an OS package)
    Result: "no vulnerabilities" ← WRONG — the image IS vulnerable

  With enhanced scanning (Inspector2):
    App packages: log4j-core-2.14.1.jar found in Maven dependencies
    Result: CRITICAL: CVE-2021-44228 — Log4Shell
    Action: Rebuild with log4j-core 2.17.1

This is why enhanced scanning — which covers application packages —
is required in production, not just basic OS-level scanning.
```

### What the ECR Scan Results Mean in Practice

When Inspector scans your image, it checks every package it finds against
the NVD (National Vulnerability Database) and Amazon's own CVE feeds.
The results you see in ECR (Critical, High, Medium, Low) directly tell you
your exposure. A `Fix available: YES` means you can resolve it today
by rebuilding with the patched package version.

> **What we see in this demo:** Even a minimal Node.js 22 Alpine image
> shows real findings. As seen in the actual scan results — Critical: 1,
> High: 8, Medium: 1 — these come from OpenSSL and picomatch packages
> bundled in the base image. This is normal and expected. It demonstrates
> why continuous scanning matters: the base image was published without
> these CVEs but new ones were discovered afterward.

---

## Lifecycle Policy — Three-Tier Cost and Compliance Strategy

### The Problem Without a Lifecycle Policy

```
Without lifecycle policy on a busy repository:

  Day 1:    1 image
  Week 4:   28 images (1 push/day)
  Month 6:  180 images
  Month 12: 365 images

  Storage cost at 100MB/image compressed:
    Year 1:  365 × 100MB = 36.5GB × $0.10 = $3.65/month

  Across 20 microservices: $73/month in ECR storage alone.
  With larger images (Java, .NET): 5–10× more expensive.
  → Lifecycle policies are not optional — they are essential.
```

### Three-Tier Policy Design

```
Tier 1 — Keep active releases (count-based expire)
  Rule: keep last 10 images tagged v*.*.*
  Action: expire (delete) oldest when 11th is pushed
  Why: You need 10 rollback targets. The 11th oldest is too old to be useful.
  Coverage: tagged release images

Tier 2 — Archive stale images (pull-time-based archive) [Nov 2025]
  Rule: archive any image not pulled in 90 days
  Action: transition to archive storage class
  Why: Compliance requires retention. Archive is cheaper than standard.
       Archived images can be restored in ~20 minutes if needed.
       They no longer count against your repository image limit.
  Coverage: all images (tagStatus: any)

Tier 3 — Clean up untagged layers (age-based expire)
  Rule: delete untagged images older than 1 day
  Action: expire (delete)
  Why: Multi-stage Docker builds leave untagged intermediate image layers.
       These accumulate silently and cost money without providing value.
  Coverage: untagged images only
```

**How the Three Tiers Connect**

The three rules work as a funnel — each one handles a different
category of image, and together they cover every image your
repository will ever contain:

```
Every image in the repository
          │
          ▼
┌─────────────────────────────────────────────────────────────────┐
│  TIER 1 — Active releases (tagged v*.*.*)                       │
│  Rule: keep last 10                                             │
│  "I need these for rollbacks — keep 10, delete the oldest"     │
│  Action: expire (delete) the 11th when the 11th arrives        │
│  Coverage: your versioned release images                        │
└───────────────────────────────┬─────────────────────────────────┘
                                │  images not matched by Tier 1
                                ▼
┌─────────────────────────────────────────────────────────────────┐
│  TIER 2 — Untagged layers                                       │
│  Rule: delete after 1 day                                       │
│  "These are leftover build artifacts — clean daily"             │
│  Action: expire (delete) after 1 day since push                 │
│  Coverage: untagged images (multi-stage build leftovers)        │
└───────────────────────────────┬─────────────────────────────────┘
                                │  images not matched by Tier 1 or 2
                                ▼
┌─────────────────────────────────────────────────────────────────┐
│  TIER 3 — Stale images (any tag status, not pulled in 90 days)  │
│  Rule: archive after 90 days without a pull                     │
│  "We must keep it for compliance but nobody uses it"            │
│  Action: transition to archive storage (cheaper, restorable)   │
│  Coverage: everything else — catch-all                          │
└─────────────────────────────────────────────────────────────────┘
```

> **Why this order matters:** Tier 1 handles your most important images
> first. Tier 2 handles the noise (untagged). Tier 3 is the catch-all
> safety net. If Tier 3 ran first (`tagStatus: any`), it would match
> everything — including your active releases — before Tier 1 could
> protect them. The priority numbers enforce this evaluation order.

### Archive Storage Class — What It Means in Practice

```
Standard storage:  image is available for docker pull immediately
Archive storage:   image is NOT available for docker pull
                   restore required (~20 minutes via console)
                   Inspector STOPS scanning archived images
                   does NOT count against per-repo image limit

Cost comparison (approximate):
  Standard storage: $0.10/GB/month
  Archive storage:  significantly lower (check current AWS pricing page)

Archive = compliance retention at reduced cost
        = "we need to keep it but won't use it"

To restore an archived image:
  ECR console → repository → select archived image
  Actions → Restore image → wait ~20 minutes
```

### Why tagStatus: any Must Have the Highest Priority Number

The console creates rules in priority order — **lower number = evaluated
first**. A rule with `tagStatus: any` matches every image regardless of
whether it is tagged or untagged. If this rule had priority 1, ECR would
apply it to all images (including your active `v*.*.*` releases) before
any of the more specific rules could protect them.

```
CORRECT order (what we use):
  Priority 1:  tagged v*.*.* → expire when > 10        ← runs first
  Priority 2:  untagged      → expire after 1 day      ← runs second
  Priority 10: any           → archive after 90d pulls  ← runs last

If Tier 3 ran first (WRONG):
  Priority 1:  any → archive after 90d pulls
  →  v1.0.0 pushed 91 days ago and not pulled → archived!
  →  But Tier 1 says keep last 10 → conflict, Tier 3 already ran

ECR AWS constraint: tagStatus: any MUST have the highest priority
number in your policy. Convention: use 10 or 100, not 3, so you
can insert new rules between 2 and 10 without renumbering.
```

> **Visible in the Create lifecycle rule console form (image-15):**
> The form shows: Image tag status → Tagged (wildcard) / Tagged (prefix) /
> Untagged / Any. The `Any` option is what maps to `tagStatus: any` in JSON.
> Match criteria shows: Days since image created / Days since last recorded
> pull time / Days since image archived / Image count — these map to the
> JSON countType values.

---

## Architecture

```
┌──────────────────────────────────────────────────────────────────────┐
│  Developer Workstation / CI runner (your laptop or CodeBuild)        │
│                                                                      │
│   Dockerfile ──► docker build ──► docker tag ──► docker push         │
│                                         │                            │
│                  aws ecr get-login-password ─► IAM STS token (12h)   │
│                  docker login --username AWS --password-stdin         │
└────────────────────────────────────────────│─────────────────────────┘
                                             │ HTTPS 443
                                             ▼
┌──────────────────────────── AWS Account (us-east-1) ─────────────────┐
│                                                                      │
│  ┌────────────────── ECR Private Registry ────────────────────────┐  │
│  │                                                                │  │
│  │  ┌──── Repository: finedge/ledger-api ──────────────────────┐  │  │
│  │  │  Tag immutability: IMMUTABLE                             │  │  │
│  │  │  Mutable tag exclusion: latest (stays mutable)           │  │  │
│  │  │  Encryption: AES-256                                     │  │  │
│  │  │                                                          │  │  │
│  │  │  Images:                                                 │  │  │
│  │  │  ┌───────────┐  ┌───────────┐  ┌───────────┐             │  │  │
│  │  │  │  v1.0.0   │  │  v1.0.1   │  │  latest   │             │  │  │
│  │  │  │ IMMUTABLE │  │ IMMUTABLE │  │  MUTABLE  │             │  │  │
│  │  │  └───────────┘  └───────────┘  └───────────┘             │  │  │
│  │  │                                                          │  │  │
│  │  │  Lifecycle policy (3 rules):                             │  │  │
│  │  │  Rule 1  (priority 1) ──► keep last 10 v*.*.* → expire   │  │  │
│  │  │  Rule 2  (priority 2) ──► untagged > 1 day   → expire    │  │  │
│  │  │  Rule 10 (priority 10)──► not pulled 90d     → archive   │  │  │
│  │  └──────────────────────────────────────────────────────────┘  │  │
│  │                                                                │  │
│  │  ┌──── Pull-through cache ──────────────────────────────┐      │  │
│  │  │  ecr-public/* ──► public.ecr.aws/*                   │      │  │
│  │  │  (nginx, node, httpd — proxied through private ECR)  │      │  │
│  │  └──────────────────────────────────────────────────────┘      │  │
│  └────────────────────────────────────────────────────────────────┘  │
│                                                                      │
│  ┌────────────────── Amazon Inspector (Enhanced Scanning) ────────┐  │
│  │  Trigger: on push + continuous (new CVE → rescan all images)   │  │
│  │  Scope: OS packages + Node.js/Python/Java/Go app packages      │  │
│  │  Findings: visible in ECR console → image → Vulnerabilities    │  │
│  │  Also visible: Inspector → Findings → By container image       │  │
│  └────────────────────────────────────────────────────────────────┘  │
│                                                                      │
│  ┌────────────────── IAM ─────────────────────────────────────────┐  │
│  │  Group: finedge-developers (used when adding team members)     │  │
│  │    Policy: FinEdgeECRPushPolicy (push + pull, no delete)       │  │
│  │                                                                │  │
│  │  Allowed:  ecr:GetAuthorizationToken (auth)                    │  │
│  │            ecr:BatchCheckLayerAvailability (push)              │  │
│  │            ecr:InitiateLayerUpload (push)                      │  │
│  │            ecr:UploadLayerPart (push)                          │  │
│  │            ecr:CompleteLayerUpload (push)                      │  │
│  │            ecr:PutImage (push)                                 │  │
│  │            ecr:BatchGetImage (pull)                            │  │
│  │            ecr:DescribeImages (list)                           │  │
│  │                                                                │  │
│  │  Denied:   ecr:DeleteRepository                                │  │
│  │            ecr:PutLifecyclePolicy                              │  │
│  │            ecr:PutRegistryScanningConfiguration                │  │
│  └────────────────────────────────────────────────────────────────┘  │
└──────────────────────────────────────────────────────────────────────┘
```

---

## Prerequisites

### Required Tools

| Tool | Version | Why needed | Install |
|---|---|---|---|
| AWS CLI | v2.34+ | All ECR and IAM commands | [Official installer](https://docs.aws.amazon.com/cli/latest/userguide/getting-started-install.html) |
| Docker Desktop or Engine | 27.x+ | Build, tag, push images | [docs.docker.com](https://docs.docker.com/get-docker/) |
| Git | any | Clone repo, version control | Pre-installed on most systems |

### Before You Start — Checklist

```
□ AWS CLI configured: aws configure (region: us-east-1)
□ AWS account: admin or power-user permissions for initial setup
□ Docker daemon running: docker info shows no errors
□ Billing: verify you are within Free Tier or have $100 credit remaining
□ No existing ECR repository named finedge/ledger-api in us-east-1
```

### Verify Prerequisites

```bash
aws --version
# Expected: aws-cli/2.34.x Python/3.x ...

aws sts get-caller-identity
# Expected: JSON with Account, UserId, Arn

docker info --format '{{.ServerVersion}}'
# Expected: 27.x.x
```

---

## Lab Objectives

By the end of this demo, you will be able to:

1. ✅ Create an ECR private repository with immutable tags and a mutable tag exclusion for `latest`
2. ✅ Explain how ECR authentication works — the IAM token exchange flow
3. ✅ Build a multi-stage Dockerfile using ECR Public base images (no Docker Hub dependency)
4. ✅ Authenticate Docker to ECR and push a real application image
5. ✅ Enable Enhanced Scanning (Inspector2) at the registry level with continuous mode
6. ✅ Read and interpret Inspector findings — understand what CVEs are and how to act on them
7. ✅ Apply a production-grade lifecycle policy using the console rule form
8. ✅ Configure pull-through cache for ECR Public images via the 3-step wizard
9. ✅ Create a least-privilege IAM policy and developer group
10. ✅ Clean up all resources completely to avoid charges

---

## Directory Structure

```
01-ecr-foundation/
├── README.md                     ← this file
├── AWS-CLI-AUTH-GUIDE.md                     
└── src/
    ├── app/
    │   ├── Dockerfile            ← multi-stage Node.js 22 build
    │   ├── package.json          ← minimal Express 4.21.x app
    │   └── server.js            ← /health and /api/ledger endpoints
    ├── policies/
    │   ├── ecr-lifecycle.json    ← lifecycle policy (3 rules)
    │   └── ecr-push-policy.json  ← IAM least-privilege push policy
    └── scripts/
        └── push.sh              ← build + tag + push helper
```

---

## Step 1: Set Environment Variables

Set these once in your terminal. Every command in this demo references them.

```bash
export AWS_REGION="us-east-1"  
export AWS_ACCOUNT_ID=$(aws sts get-caller-identity --query Account --output text)
export ECR_REGISTRY="${AWS_ACCOUNT_ID}.dkr.ecr.${AWS_REGION}.amazonaws.com"
export REPO_NAME="finedge/ledger-api"

echo "Region   : $AWS_REGION"
echo "Account  : $AWS_ACCOUNT_ID"
echo "Registry : $ECR_REGISTRY"
echo "Repo     : $REPO_NAME"
```

**Expected output:**
```
Region   : us-east-1
Account  : 123456789012
Registry : 123456789012.dkr.ecr.us-east-1.amazonaws.com
Repo     : finedge/ledger-api
```

> If `AWS_ACCOUNT_ID` is empty, your AWS CLI is not authenticated.
> Run `aws configure` and re-enter your credentials before proceeding.

---

## Step 2: Create the ECR Repository

The repository is the top-level container for all versions of one image —
equivalent to a Docker Hub repository (e.g. `nginx/nginx`) but private,
IAM-controlled, and encrypted at rest.

### 2a — Open the ECR Console

**Navigate to:** AWS Console top search bar → type **ECR** → click
**Elastic Container Registry** → left sidebar → **Private registry →
Repositories** → click orange **Create repository** button (top right)

### 2b — Fill in the Create Repository Form

![Create private repository form](images/image.png)

The form has four sections. Fill them as follows:

**General settings:**

| Field | Value | Why |
|---|---|---|
| Repository name | `finedge/ledger-api` | The `finedge/` prefix groups all FinEdge team repos together — makes IAM policy scoping and browsing simpler |

**Image tag settings:**

| Field | Value | Why |
|---|---|---|
| Image tag mutability | **Immutable** | Prevents any tag (e.g. `v1.0.0`) from being silently overwritten once pushed |
| Mutable tag exclusions | `latest` | `latest` is excluded from immutability — developers can keep updating it for local builds without bumping a version |

> **How to add the exclusion:** After selecting Immutable, a **Mutable tag
> exclusions** field appears. Type `latest` in the filter box and click
> **Add filter**. This field was introduced in July 2025.

**Encryption settings:**

| Field | Value | Why |
|---|---|---|
| Encryption configuration | AES-256 | Industry-standard encryption at rest — sufficient for most workloads. KMS is covered in a later demo |

**Image scanning settings:**

> This section shows a **Deprecation warning** — "This setting has been
> moved to a registry level configuration with repository filtering."
> Leave it as-is (disabled). We configure enhanced scanning at the
> registry level in Step 5 — the correct current approach.

Click **Create repository**.

### 2c — Confirm Repository Was Created

After creation, you are redirected to the Private repositories list.
A green banner confirms: **"Successfully created private repository,
finedge/ledger-api"**

![Repository list showing finedge/ledger-api created with Immutable tag and AES-256](images/image-1.png)

The list shows:
- Repository name: `finedge/ledger-api`
- Tag immutability: **Immutable**
- Encryption type: AES-256

Click `finedge/ledger-api` to open the repository detail page.

### 2d — Review the Repository Summary Page

![Repository summary page showing details, configuration, and pull counts](images/image-2.png)

The Summary tab shows:
```
Repository details:
  Repository name:   finedge/ledger-api
  Repository URI:    165015980598.dkr.ecr.us-east-1.amazonaws.com/finedge/ledger-api
  Repository ARN:    arn:aws:ecr:us-east-1:165015980598:repository/finedge/ledger-api
  Tag mutability:    Immutable
  Mutable tag exclusions: -  (shows your exclusion pattern once added)
  Scan frequency:    Manual   ← changes to Continuous after Step 5

Configuration:
  Lifecycle policy:  No lifecycle policy  ← set in Step 7
  Permissions:       No repository permission policy
```

The repository is ready. No images yet — we push in Step 4.

---

## Step 3: Build the Sample Application

### 3a — Review the Application Files

**`src/app/server.js`** — two endpoints used throughout this demo series:

```javascript
const express = require('express');
const app = express();
const PORT = process.env.PORT || 3000;
const VERSION = process.env.APP_VERSION || '1.0.0';

app.get('/health', (req, res) => {
  res.json({ status: 'ok', version: VERSION, timestamp: new Date().toISOString() });
});

app.get('/api/ledger', (req, res) => {
  res.json({
    account: 'ACC-001', currency: 'CAD', balance: 12450.75,
    transactions: [
      { id: 'TXN-001', amount: 500.00,  type: 'credit', date: '2026-05-01' },
      { id: 'TXN-002', amount: -120.50, type: 'debit',  date: '2026-05-01' },
    ]
  });
});

app.listen(PORT, () => console.log(`ledger-api v${VERSION} listening on :${PORT}`));
```

**`src/app/package.json`:**

```json
{
  "name": "ledger-api",
  "version": "1.0.0",
  "main": "server.js",
  "scripts": { "start": "node server.js" },
  "dependencies": { "express": "^4.21.2" },
  "engines": { "node": ">=22.0.0" }
}
```

### 3b — Review the Dockerfile

**`src/app/Dockerfile`** — multi-stage build:

```dockerfile
# ── Stage 1: builder ──────────────────────────────────────────────────
FROM public.ecr.aws/docker/library/node:22-alpine AS builder
# WHY ECR Public: avoids Docker Hub rate limits in AWS environments.
# node:22-alpine = Node.js 22 LTS on Alpine Linux (~5MB base OS)

WORKDIR /build
COPY package.json .
RUN npm install --omit=dev && npm cache clean --force
# --omit=dev: production dependencies only — no test tools
# cache clean: removes npm cache from the image layer (smaller image)

# ── Stage 2: runtime ──────────────────────────────────────────────────
FROM public.ecr.aws/docker/library/node:22-alpine
# WHY multi-stage: Stage 1 has npm, build tools, and cache.
# Stage 2 starts fresh — only node_modules and app code are copied.
# Build tools are NOT in the production image → smaller attack surface.

# WHY non-root user: if the app is compromised, the attacker runs as
# "appuser" with no system access — not as root.
RUN addgroup -S appgroup && adduser -S appuser -G appgroup

WORKDIR /app
COPY --from=builder /build/node_modules ./node_modules
COPY server.js .
COPY package.json .

USER appuser
EXPOSE 3000

# WHY HEALTHCHECK: ECS uses this to determine if the container is
# ready to serve traffic. Without it, ECS marks the task healthy
# immediately on start — before the server is actually listening.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "require('http').get('http://localhost:3000/health', \
    r => process.exit(r.statusCode===200?0:1))"

CMD ["node", "server.js"]
```

### 3c — Build the Image

```bash
cd src/app

docker build \
  --tag "${ECR_REGISTRY}/${REPO_NAME}:v1.0.0" \
  --tag "${ECR_REGISTRY}/${REPO_NAME}:latest" \
  .
```

**Expected output (last few lines):**
```
 => [stage-1 4/4] COPY server.js .                                  0.1s
 => exporting to image                                               0.5s
 => => naming to .../finedge/ledger-api:v1.0.0
 => => naming to .../finedge/ledger-api:latest
```

**Verify the build:**
```bash
docker images | grep ledger-api
```

**Expected output:**
```
.../finedge/ledger-api  v1.0.0  abc123def456  ...  ~70MB
.../finedge/ledger-api  latest  abc123def456  ...  ~70MB
```

Both tags show the same image ID — same image, two tags.

### 3d — Test the Application Locally

```bash
docker run --rm -p 3000:3000 --name ledger-test \
  "${ECR_REGISTRY}/${REPO_NAME}:v1.0.0"
```

**Expected (in the docker run terminal):**
```
ledger-api v1.0.0 listening on :3000
```

**In a second terminal:**
```bash
curl http://localhost:3000/health
# Expected: {"status":"ok","version":"1.0.0","timestamp":"..."}

curl http://localhost:3000/api/ledger
# Expected: {"account":"ACC-001","currency":"CAD","balance":12450.75,...}
```

Stop the container:
```bash
docker stop ledger-test
```

---

## Step 4: Authenticate Docker to ECR and Push

### 4a — Authenticate Docker to ECR

```bash
aws ecr get-login-password --region "$AWS_REGION" \
  | docker login --username AWS --password-stdin "$ECR_REGISTRY"
```

**Flag explanation:**
- `get-login-password`: calls `GetAuthorizationToken` API — returns a 12-hour token
- `--region`: must match the region of your ECR registry
- `--username AWS`: literal string "AWS" — required by Docker protocol, not your IAM username
- `--password-stdin`: reads token from stdin — never stored in shell history

**Expected output:**
```
Login Succeeded
```

### 4b — Push Both Tags

```bash
docker push "${ECR_REGISTRY}/${REPO_NAME}:v1.0.0"
```

**Expected output:**
```
The push refers to repository [.../finedge/ledger-api]
a1b2c3d4e5f6: Pushed
b2c3d4e5f6a1: Pushed
v1.0.0: digest: sha256:abcdef1234567890... size: 1856
```

```bash
docker push "${ECR_REGISTRY}/${REPO_NAME}:latest"
```

**Expected output:**
```
a1b2c3d4e5f6: Layer already exists   ← same image, layers reused
latest: digest: sha256:abcdef1234567890... size: 1856
```

### 4c — Verify Both Images Are in ECR

**Navigate to:** ECR → Repositories → `finedge/ledger-api` → **Images** tab

![Images tab showing latest,v1.0.0 tag both pointing to same digest 57.84MB](images/image-3.png)

The Images tab shows one row with **two tags** (`latest, v1.0.0`) sharing the
same digest — confirming they are the same image. The `Last pulled at` column
shows `-` because the image has only been pushed, not yet pulled.

### 4d — Test That Immutability Is Enforced

```bash
docker build --build-arg DUMMY_ARG=test \
  --tag "${ECR_REGISTRY}/${REPO_NAME}:v1.0.0" .

docker push "${ECR_REGISTRY}/${REPO_NAME}:v1.0.0"
```

**Expected output:**
```
denied: Tag v1.0.0 cannot be overwritten because the repository is immutable.
```

`v1.0.0` is permanently locked — nobody can silently change what it means.

---

## Step 5: Enable Enhanced Scanning (Amazon Inspector)

Enhanced scanning requires two steps:
1. Activate Amazon Inspector for your account
2. Configure ECR to use Enhanced scanning at the registry level

### 5a — Activate Amazon Inspector

**Navigate to:** AWS Console top search bar → type **Inspector** →
click **Amazon Inspector**

The first-time activation screen appears:

![Inspector Activate Inspector page showing Service permissions section and Activate this account button](images/image-4.png)

The page shows:
- **Service permissions**: activating Inspector grants it permission to
  discover and classify security issues in your AWS resources
- **Activate this account** button (orange, bottom right)

Click **Activate this account**.

Wait approximately 2 minutes. Inspector activates in the background.

### 5b — Confirm Inspector Is Active

After activation, you are redirected to the Inspector **Summary** dashboard:

![Inspector Summary dashboard showing Environment coverage with Container repositories 0/0 and Critical findings showing 0](images/image-5.png)

The dashboard shows:
- **Environment coverage**: Container repositories: 0/0 repositories — no
  images scanned yet (we haven't configured ECR scanning mode yet)
- **Critical findings**: 0 across all resource types — nothing scanned yet
- Left sidebar shows the full Inspector menu: Findings, SBOMs, CIS scans,
  Code security, Suppression rules, Settings

> **Free trial note:** Amazon Inspector offers a 30-day free trial.
> Enhanced scanning of ECR images is included in the trial.
> After 30 days: ~$0.11 per image per month for continuous scanning.

### 5c — Configure ECR Registry Scanning Mode

**Navigate to:** ECR → Private registry (left sidebar) → **Features &
Settings** → **Scanning**

![ECR Scanning configuration page showing Enhanced scanning selected with Continuously scan all repositories checkbox checked](images/image-6.png)

The Scanning configuration page shows two options:

**Scan type:**
- **Basic scanning** — free, OS packages only, manual or on-push trigger
- **Enhanced scanning** — Inspector2, OS + application packages, continuous

Select **Enhanced scanning**.

**Continuous scanning filters** section appears:
- **Continuously scan all repositories** checkbox — check this ✅

This means every repository in your registry (now and future) will be
continuously scanned — re-scanned whenever new CVEs are published.

> **Scan on push filters**: this section configures which repos get scanned
> on every push (in addition to continuous scanning). Leave unchecked for now —
> continuous scanning already covers this.

Click **Save**.

---

## Step 6: View Scan Findings

After configuring enhanced scanning, Inspector begins scanning images
that already exist in the registry. Wait 2–5 minutes for the initial
scan to complete.

### 6a — View Findings via ECR Console

**Navigate to:** ECR → Repositories → `finedge/ledger-api` → **Images** tab

![ECR Images tab showing latest,v1.0.0 image row](images/image-7.png)

Click the **`latest, v1.0.0`** link in the Image tags column to open the
image detail page.

The image detail page shows two sections:

**Details section:**
```
Image tags:  latest, v1.0.0
URI:         165015980598.dkr.ecr.us-east-1.amazonaws.com/finedge/ledger-api:latest
Digest:      sha256:6be0794aeecc5788582a12134...
Image status: Active
```

**Scanning and vulnerabilities section:**

![Image detail page showing Scanning and vulnerabilities section with Critical 1, High 8, Medium 1, Low 0, Info 0](images/image-8.png)

```
Status:              ✅ Active — Continuous scan is selected for image
Scan completed at:   May 02, 2026, 04:19:50 (UTC-04)
Vulnerability details: See extended details in Inspector ↗

Critical  High  Medium  Low  Info
   1        8      1     0    0
```

Scroll down to see the **Vulnerabilities (10)** table with columns:
Name | Vulnerable package | Severity | Description | Status | Fixed in |
Exploit available | Fix available | Remediation

### 6b — Understanding the Actual Findings

![Vulnerabilities table showing CVE-2026-31789 Critical openssl, CVE-2026-31790 High openssl, CVE-2026-33671 High picomatch](images/image-9.png)

The findings in this image reveal two categories:

**OpenSSL vulnerabilities (Critical + High):**
- `CVE-2026-31789` — CRITICAL — openssl/openssl — heap buffer overflow
  when processing oversized OCTET STRING values in X.509 certificates
- `CVE-2026-31790` — HIGH — openssl/openssl — RSA/RSASVE key encapsulation
  memory leak (sensitive data disclosure risk)
- Multiple other HIGH openssl CVEs

**Application package vulnerability (High):**
- `CVE-2026-33671` — HIGH — picomatch — RegEx Denial of Service (ReDoS)
  when processing crafted extglob patterns. **Fixed in: 4.0.4**

> **Why does Node.js 22 Alpine have these findings?**
> Alpine Linux bundles OpenSSL as a system library. New CVEs in OpenSSL are
> discovered regularly — this image was built with a version that predates
> these CVE publications. This is exactly why continuous scanning exists:
> the image was safe when built, but new vulnerabilities were published
> afterward and Inspector detected them without needing a new push.
>
> **What to do:** For the picomatch CVE, update your `package.json` to
> require `picomatch@>=4.0.4`. For OpenSSL, rebuild with a newer
> `node:22-alpine` patch version once Alpine releases updated packages.
> The `Fix available: YES` column tells you whether a fix is ready.

### 6c — View All Findings via Inspector Console

**Navigate to:** Amazon Inspector → left sidebar → **Findings**

![Inspector Findings page showing 10 findings with tabs: All, By vulnerability, By instance, By container image, By container repository, By Lambda function](images/image-10.png)

The Findings page shows all 10 findings with:

**Tabs at the top:**
- **All** — all findings across all resource types
- **By vulnerability** — group by CVE ID
- **By container image** — group by image (most useful for ECR work)
- **By container repository** — all images in a repo

**Filter options:**
- Finding status: **Active** (default — shows live findings)
- Filter criteria: add filters by Severity, Package, Fix available, etc.

Click any row to expand the finding detail — shows the full CVE description,
affected package version, CVSS score breakdown, and remediation guidance.

---

## Step 7: Apply the Lifecycle Policy

### How to Build Lifecycle Policies

ECR lifecycle policies are built using the AWS console's rule form or by
writing JSON directly. The console form (shown in the screenshots) maps
directly to the JSON structure — every field in the form corresponds to
a JSON property.

The AWS documentation for all available JSON fields and valid combinations:
[ECR Lifecycle policy examples](https://docs.aws.amazon.com/AmazonECR/latest/userguide/lifecycle_policy_examples.html)

### 7a — Review the Policy File

**`src/policies/ecr-lifecycle.json`:**

```json
{
  "rules": [
    {
      "rulePriority": 1,
      "description": "Keep last 10 release images (v*.*.*)",
      "selection": {
        "tagStatus": "tagged",
        "tagPatternList": ["v*.*.*"],
        "countType": "imageCountMoreThan",
        "countNumber": 10
      },
      "action": {
        "type": "expire"
      }
    },
    {
      "rulePriority": 2,
      "description": "Delete untagged build layers after 1 day",
      "selection": {
        "tagStatus": "untagged",
        "countType": "sinceImagePushed",
        "countUnit": "days",
        "countNumber": 1
      },
      "action": {
        "type": "expire"
      }
    },
    {
      "rulePriority": 10,
      "description": "Archive any image not pulled in 90 days (compliance retention)",
      "selection": {
        "tagStatus": "any",
        "countType": "sinceImagePulled",
        "countUnit": "days",
        "countNumber": 90
      },
      "action": {
        "type": "transition",
        "targetStorageClass": "archive"
      }
    }
  ]
}
```

**Why priority 10 for the last rule and not priority 3?**

AWS requires that any rule with `tagStatus: any` must have the **highest
priority number** (evaluated last). Using 10 instead of 3 makes it easy to
insert more specific rules (priority 3–9) later without having to renumber
the catch-all rule. This is a common convention in production lifecycle policies.
Above policy is used as the authoritative source for the three rules in
this demo. Use it as a template when building lifecycle policies for
new repositories by modifying:
- `tagPatternList` — change `v*.*.*` to match your team's tag convention
- `countNumber` — adjust from 10 to however many rollback images you need
- `countNumber` in the sinceImagePulled rule — adjust 90 days to your
  compliance retention requirement


### 7b — Preview Before Applying (Dry Run)

**Navigate to:** ECR → Repositories → `finedge/ledger-api` →
**Lifecycle policy** tab

![Lifecycle policy tab showing No rules state with Preview rules, Actions, and Create rule buttons](images/image-11.png)

The Lifecycle policy tab shows:
- **Lifecycle policy rules** section: "No rules — No lifecycle policy was
  found for this registry"
- Buttons: Edit | Delete | **Preview rules** | Actions | **Create rule**
- **Lifecycle events** section below: CloudTrail events from the last 7 days

Click **Preview rules** to open the dry-run interface.

![Preview lifecycle policy rules page showing Copy policy from dropdown, Add button, and No preview status](images/image-12.png)

The Preview page shows:
- **Copy policy from** dropdown (top right) — copy rules from another
  repository's existing policy (useful for standardising across repos)
- **Add** button — add test rules one at a time using the same form as
  Create rule
- **Start preview** button (greyed out until rules are added)
- **Preview results** section: "No preview" until you run the preview
- **Apply preview as policy** button — promotes the tested rules to live
  policy once you are satisfied

Click **Add** to open the test rule form:

![Add test lifecycle rule form showing Rule priority, description, Image tag status options, Match criteria, Days before action, and Rule action fields](images/image-13.png)

**Add test lifecycle rule form fields:**

| Field | Options | What it controls |
|---|---|---|
| Rule priority | Number | Evaluation order — lower = first |
| Rule description | Free text | Optional label for the rule |
| Image tag status | Tagged (wildcard) / Tagged (prefix) / Untagged / Any | Which images this rule applies to |
| Image tag filters | Pattern | Only visible for Tagged options — e.g. `v*.*.*` |
| Match criteria | Days since image created / Days since last recorded pull time / Days since image archived / Image count | How the rule decides when to act |
| Days before action | Number | Threshold for the match criteria |
| Rule action | **Expire** (deletes) / **Archive** (moves to archive storage) | What happens when criteria is met |

> Add each of your three rules using this form, then click **Start preview**
> to see which existing images would be affected. With only 1–2 images
> and a keep-10 rule, no images will be affected — which is correct.

![Preview lifecycle policy rules](images/image-19.png)

### 7c — Create the Live Lifecycle Rules

Go back to the **Lifecycle policy** tab. Click **Create rule**.

![Create lifecycle rule form — same fields as Add test lifecycle rule with Destructive action warning banner at top](images/image-15.png)

The Create lifecycle rule form is identical to the test rule form, with
one addition: a **Destructive action warning** banner at the top —
"Amazon ECR recommends using a Lifecycle Policy Preview to determine
the immediate impact of adding a new rule will have on your existing images."

**Create Rule 1 — Keep last 10 release images:**

| Field | Value |
|---|---|
| Rule priority | `1` |
| Rule description | `Keep last 10 release images (v*.*.*)` |
| Image tag status | **Tagged (wildcard matching)** |
| Image tag filters | `v*.*.*` |
| Match criteria | **Image count** |
| Image count | `10` |
| Rule action | **Expire** |

Click **Save**.

**Create Rule 2 — Delete untagged layers after 1 day:**

| Field | Value |
|---|---|
| Rule priority | `2` |
| Rule description | `Delete untagged build layers after 1 day` |
| Image tag status | **Untagged** |
| Match criteria | **Days since image created** |
| Days before action | `1` |
| Rule action | **Expire** |

Click **Save**.

**Create Rule 3 — Archive stale images:**

| Field | Value |
|---|---|
| Rule priority | `10` |
| Rule description | `Archive any image not pulled in 90 days` |
| Image tag status | **Any** |
| Match criteria | **Days since last recorded pull time** |
| Days before action | `90` |
| Rule action | **Archive** |

Click **Save**.

> **Why priority 10 for Rule 3 and not priority 3?**
> `tagStatus: Any` matches everything — it must be evaluated LAST.
> Using 10 (not 3) leaves room to insert new specific rules at
> priorities 3–9 in future without renumbering the catch-all.

> **When does the policy run?**
> ECR evaluates lifecycle policies and acts within 24 hours of an image
> meeting the criteria. It is not instantaneous — this is by design
> to prevent accidental immediate deletion.

---

## Step 8: Push v1.0.1 — Verify Lifecycle Policy Behaviour

Push a second release immediately after creating the policy to confirm:
- Both versions coexist (policy keeps 10, we only have 2)
- `latest` correctly points to the newest image
- `v1.0.0` is untouched

```bash
docker build \
  --tag "${ECR_REGISTRY}/${REPO_NAME}:v1.0.1" \
  --tag "${ECR_REGISTRY}/${REPO_NAME}:latest" \
  src/app/

docker push "${ECR_REGISTRY}/${REPO_NAME}:v1.0.1"
docker push "${ECR_REGISTRY}/${REPO_NAME}:latest"
```

**Verify in console:**

**Navigate to:** ECR → `finedge/ledger-api` → **Images** tab

You should now see two rows:
```
Image tags      Type   Created at           Size (MB)  Digest
─────────────────────────────────────────────────────────────────
latest, v1.0.1  Image  May 02, 2026 10:05   57.84      sha256:ghijkl...
latest→v1.0.0   Image  May 02, 2026 10:00   57.84      sha256:abcdef...
```

- `v1.0.0` is still present — lifecycle policy only removes after 10 exceed
- `latest` now points to `v1.0.1`'s digest
- Policy Rule 1 did not fire — correct (only 2 images, policy keeps 10)

**Verify via CLI:**

```bash
aws ecr describe-images \
  --repository-name "$REPO_NAME" \
  --query 'sort_by(imageDetails, &imagePushedAt)[*].{Tag:imageTags[0],Pushed:imagePushedAt}' \
  --output table
```

**Expected output:**
```
--------------------------------------------------------------
|                      DescribeImages                        |
+--------+----------------------------------------------------+
|  Tag   |  Pushed                                           |
+--------+----------------------------------------------------+
| v1.0.0 |  2026-05-02T10:00:00+00:00                       |
| v1.0.1 |  2026-05-02T10:05:00+00:00                       |
+--------+----------------------------------------------------+
```

---

## Step 9: Configure Pull-Through Cache for ECR Public

Pull-through cache proxies public images through your private registry.
Instead of `docker pull nginx:1.27` (Docker Hub, rate-limited), your team
runs `docker pull <your-registry>/ecr-public/nginx/nginx:1.27`.
ECR fetches from ECR Public, caches it, and serves all subsequent pulls
from your account.

### Why This Matters in Production

```
Without pull-through cache:
  ECS task definition: image: nginx:1.27
  → ECS pulls from Docker Hub
  → Docker Hub rate limit: 100 pulls/6h per unauthenticated IP
  → 20 tasks starting simultaneously → rate limit hit → task launch fails

With pull-through cache:
  ECS task definition: image: <your-ecr>/ecr-public/nginx/nginx:1.27
  → ECS pulls from your private ECR — no rate limits
  → All pulls through one IAM-controlled egress point
  → Lifecycle policy controls cache storage cost
```

### 9a — Create the Pull-Through Cache Rule (3-Step Wizard)

**Navigate to:** ECR → Private registry → Features & Settings →
**Pull through cache** → click orange **Add rule** button (top right)

![Pull through cache rules page showing no rules yet and Add rule button](images/image-16.png)

The wizard has three steps:

**Step 1: Specify upstream**

![Step 1 - Specify upstream showing How it works diagram and ECR Public selected as upstream registry](images/image-17.png)

The page shows a **"How it works"** diagram:
```
Content pulled      Amazon ECR        Content is served    Upstream
from specified  ←── creates a     ←── from ECR. ECR syncs ←── registry
URI                 private repo       when images pulled
                    automatically
```

Under **Upstream registry**:
- Registry dropdown: select **ECR Public** (public.ecr.aws) ← already selected

Click **Next**.

**Step 2: Specify namespaces**

![Step 2 - Specify namespaces showing Cache namespace prefix ecr-public and Upstream namespace No prefix selected](images/image-18.png)

**Cache namespace** section:
- Select **A specific prefix**
- Cache repository prefix: `ecr-public`

**Upstream namespace** section:
- Select **No prefix** — ECR will pull from any upstream repository.
  The full upstream repository name is appended to the cache prefix.

The **Namespace example** at the bottom shows:
```bash
# docker pull
docker pull 165015980598.dkr.ecr.us-east-1.amazonaws.com/ecr-public/prod-apps/core:1.01

# upstream URL, ECR checks for updates and pulls into cache if updated
/prod-apps/core:1.01

# cache repo created
ecr-public/prod-apps/core
```

This confirms: pulling `<your-ecr>/ecr-public/nginx/nginx:1.27` will
create a cached repo at `ecr-public/nginx/nginx` in your account.

Click **Next** → review settings → click **Create rule** (or Save).

### 9b — Test the Pull-Through Cache

```bash
docker pull "${ECR_REGISTRY}/ecr-public/nginx/nginx:1.27"
```

**Expected output:**
```
1.27: Pulling from ecr-public/nginx/nginx
a1b2c3d4: Pull complete
...
Status: Downloaded newer image for 165015980598.dkr.ecr.us-east-1.amazonaws.com/ecr-public/nginx/nginx:1.27
```

ECR automatically created the `ecr-public/nginx/nginx` repository in your
account. All subsequent pulls come from your account — no Docker Hub dependency.

---

## Step 10: Create IAM Policy and Developer Group

### 10a — Why This Policy Is Structured This Way

```
What a developer needs:
  GetAuthorizationToken  → authenticate docker to ECR
  BatchCheckLayerAvailability, InitiateLayerUpload,
  UploadLayerPart, CompleteLayerUpload, PutImage → push an image
  BatchGetImage, GetDownloadUrlForLayer → pull an image
  DescribeImages, DescribeRepositories, ListImages → browse

What a developer must NOT have:
  DeleteRepository       → permanently destroy all images
  PutLifecyclePolicy     → change cost controls and retention
  PutRegistryScanningConfiguration → disable security scanning

Resource scope: arn:aws:ecr:us-east-1:*:repository/finedge/*
  → scoped to finedge/ namespace only
  → cannot touch any other team's repositories
```

### 10b — Where This Group Is Used

The `finedge-developers` group created here is the IAM group you add
your team members to. Any IAM user added to this group automatically
inherits the push/pull permissions. When a developer leaves the team,
remove them from the group — their ECR access is revoked instantly.

```
Usage flow:
  New developer joins → IAM → Users → <developer> → Groups → Add to group
  → select finedge-developers → they can now push/pull finedge/* repos

  Developer leaves → IAM → User groups → finedge-developers
  → Users tab → remove the user → access revoked
```

This is the standard IAM group pattern for team-based access control.
Without the group, you would attach the policy to each developer user
individually — which does not scale and is error-prone.

### 10c — Review the Policy File

**`src/policies/ecr-push-policy.json`:**

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "AllowECRAuth",
      "Effect": "Allow",
      "Action": "ecr:GetAuthorizationToken",
      "Resource": "*"
    },
    {
      "Sid": "AllowImagePush",
      "Effect": "Allow",
      "Action": [
        "ecr:BatchCheckLayerAvailability",
        "ecr:InitiateLayerUpload",
        "ecr:UploadLayerPart",
        "ecr:CompleteLayerUpload",
        "ecr:PutImage"
      ],
      "Resource": "arn:aws:ecr:us-east-1:*:repository/finedge/*"
    },
    {
      "Sid": "AllowImagePull",
      "Effect": "Allow",
      "Action": [
        "ecr:BatchGetImage",
        "ecr:GetDownloadUrlForLayer",
        "ecr:DescribeImages",
        "ecr:DescribeRepositories",
        "ecr:ListImages"
      ],
      "Resource": "arn:aws:ecr:us-east-1:*:repository/finedge/*"
    }
  ]
}
```

> **Why `GetAuthorizationToken` has `Resource: "*"`:**
> This action operates at the registry level — it cannot be scoped to
> a specific repository. It only returns an authentication token; all
> subsequent push/pull actions are still restricted to `finedge/*`.

### 10d — Create the IAM Policy and Developer Group

**Navigate to:** IAM → Policies → **Create policy**

1. Click **JSON** tab → paste the contents of `ecr-push-policy.json`
2. Click **Next** → Policy name: `FinEdgeECRPushPolicy`
3. Description: `Allows developers to push/pull images to finedge/* ECR repos only`
4. Click **Create policy**

**Navigate to:** IAM → User groups → **Create group**

1. Group name: `finedge-developers`
2. Under "Attach permissions policies" → search `FinEdgeECRPushPolicy` → check ✅
3. Click **Create group**

**Verify via CLI:**

```bash
aws iam list-attached-group-policies \
  --group-name finedge-developers \
  --query 'AttachedPolicies[*].PolicyName' \
  --output text
# Expected: FinEdgeECRPushPolicy
```

---

## Verify Final State — Complete Checklist

### Console Verification

**ECR repository settings:**
Navigate to ECR → `finedge/ledger-api` → **Summary** tab

Confirm:
```
Tag mutability:     Immutable
Scan frequency:     Continuous   ← changed from Manual after Step 5
Lifecycle policy:   View policy  ← link present (was "No lifecycle policy")
```

**ECR images:**
Navigate to ECR → `finedge/ledger-api` → **Images** tab

Confirm two image rows exist with different digests (`v1.0.0` and `v1.0.1`).

**Lifecycle policy rules:**
Navigate to ECR → `finedge/ledger-api` → **Lifecycle policy** tab

Confirm three rules are listed:
```
Priority  Tag status  Tag filters  Match criteria           Action
──────────────────────────────────────────────────────────────────
1         Tagged      v*.*.*       Image count > 10         Expire
2         Untagged    -            Days since created > 1   Expire
10        Any         -            Days since pull > 90     Archive
```

**Pull-through cache:**
Navigate to ECR → Features & Settings → **Pull through cache**

Confirm one rule: Cache namespace `ecr-public` → Upstream `public.ecr.aws`

**Inspector findings:**
Navigate to Inspector → Findings → filter **By container image**

Confirm `finedge/ledger-api` image shows Active findings (Critical: 1, High: 8, Medium: 1).

**IAM group:**
Navigate to IAM → User groups → `finedge-developers` → **Permissions** tab

Confirm `FinEdgeECRPushPolicy` is attached.

### CLI Verification

```bash
# 1. Repository immutability
aws ecr describe-repositories \
  --repository-names "$REPO_NAME" \
  --query 'repositories[0].imageTagMutability' --output text
# Expected: IMMUTABLE

# 2. Enhanced scanning active
aws ecr get-registry-scanning-configuration \
  --query 'scanningConfiguration.scanType' --output text
# Expected: ENHANCED

# 3. Lifecycle policy attached
aws ecr get-lifecycle-policy \
  --repository-name "$REPO_NAME" \
  --query 'lifecyclePolicyText' --output text | python3 -m json.tool | grep description
# Expected: three description strings

# 4. Pull-through cache rule exists
aws ecr describe-pull-through-cache-rules \
  --query 'pullThroughCacheRules[*].{Prefix:ecrRepositoryPrefix,Source:upstreamRegistryUrl}' \
  --output table

# 5. IAM policy attached to group
aws iam list-attached-group-policies \
  --group-name finedge-developers \
  --query 'AttachedPolicies[*].PolicyName' --output text
# Expected: FinEdgeECRPushPolicy
```

---

## Cost Estimate

### Per-Resource Breakdown

| Resource | Free Tier | Estimated Cost | Notes |
|---|---|---|---|
| ECR storage | First 500 MB/month free | $0.10/GB/month after | ~70MB compressed × 3 images = 210MB — within free tier |
| ECR data transfer | Free within same region | $0.09/GB cross-region | Pushing from local machine in same region: free |
| Enhanced scanning (Inspector) | 30-day free trial | ~$0.11/image/month | Per actively scanned image after trial |
| Pull-through cache | No extra charge | ECR standard storage rate | nginx image cached ~60MB |
| IAM | Always free | $0 | No charge for policies, groups |
| **Demo total** | **Within Free Tier** | **< $0.05/month** | Assuming within Inspector trial |

### How to Monitor Your ECR Cost

**Navigate to:** AWS Console → Billing → Cost Explorer → filter Service: ECR

### Cost Optimisation Tips

```
1. Lifecycle policy prevents unbounded storage cost.
   20 microservices × daily builds without policy = $73/month ECR storage.
   With lifecycle (keep 10): $1/month.

2. Scope enhanced scanning to production repos only.
   Change scan filter from "Continuously scan all repositories"
   to a specific filter like "finedge/prod-*" for dev/test repos.

3. Archive stale images instead of keeping in standard storage.
   Archive is significantly cheaper — use for compliance retention.

4. Pull-through cache eliminates repeated external egress costs.
   Apply a lifecycle policy to ecr-public/* repos to control cache growth.
```

---

## Lessons Learned

### CVEs Never Stop — Continuous Scanning Is the Only Safe Default

A container image is a point-in-time snapshot. The image is safe on
push day. New CVEs are published daily. Without continuous scanning,
your images silently become vulnerable between pushes. The Node.js 22
Alpine image in this demo had zero known CVEs when it was first published —
by the time we pushed it in this demo, it had 10 active findings.
Continuous scanning detected all of them without a new push.

### Actual Scan Results Will Surprise You

Even a minimal, well-maintained base image will have findings. The
Node.js 22 Alpine image used in this demo showed Critical: 1, High: 8,
Medium: 1 — driven by OpenSSL and picomatch vulnerabilities. This is
normal and expected. The correct response is:
- `Fix available: YES` → prioritise rebuilding with fixed versions
- `Fix available: NO` → assess actual exploitability; suppress if not applicable
- `Exploit available: YES` → treat as urgent regardless of severity

### The Image Scanning Settings Section in Create Repository Is Deprecated

The "Image scanning settings" section visible in the Create repository form
(marked `— deprecated` in the console) is the old repository-level scan
configuration. It has been superseded by the registry-level scanning
configuration at **Features & Settings → Scanning**. Do not use the deprecated
section — always configure scanning at the registry level.

### `tagStatus: any` in Lifecycle Policy Must Have the Highest Priority Number

This is a hard AWS constraint. A rule matching `tagStatus: any` applies to
every image. If it runs before more specific rules, it can archive or expire
images that should be protected. Always give `tagStatus: any` the highest
priority number in your policy (convention: 10 or 100, not 3).

### ECR Token Is for the Registry, Not a Specific Repository

`aws ecr get-login-password` returns one token that covers ALL repositories
in one region in one account. You do not need a separate token per repo.
In CI/CD: run authentication once at the top of the pipeline, then push to
as many repositories as needed with that single token.

### The IAM Group Is the Mechanism for Team Access Control

The `finedge-developers` group is not just a demo artifact — it is the
production pattern for managing team access. Add new developers to the
group; they inherit all permissions. Remove them; access revokes instantly.
This is far safer than attaching policies to individual users.

### Always Check Which IAM Identity Is Active Before Running CLI Commands

```bash
aws sts get-caller-identity
```

The identity determines what is permitted. Commands that work on your local
machine (admin IAM user) may fail on an EC2 instance (EC2 role with limited
permissions). Always confirm the identity before diagnosing a CLI error.

### Non-Root Container Users and Multi-Stage Builds Are Non-Negotiable

Both are required by PCI-DSS, SOC2, and CIS Docker benchmarks — they are
not optional best practices. Non-root: if your app is compromised, the
attacker has no system access. Multi-stage: build tools, npm cache, and
intermediate layers are not in the final image. Fewer layers = smaller
attack surface = fewer CVE findings = faster pulls.

---

## What's Deprecated — Do NOT Use

| Deprecated | Use Instead | Why |
|---|---|---|
| `ecs-cli` (archived Nov 2025) | `aws ecs` CLI commands | No longer maintained |
| Repository-level scan config in Create repository form | Registry-level **Features & Settings → Scanning** | Console marks it as deprecated |
| Basic scanning for production | Enhanced scanning (Inspector2) | Misses all application package CVEs |
| Docker Hub direct base image pulls in ECS | `public.ecr.aws/docker/library/*` | Rate limits cause ECS deployment failures at scale |
| App Mesh | ECS Service Connect | App Mesh reached end-of-life in 2026 |
| Access keys on EC2/ECS tasks | IAM task roles / instance roles | Critical security violation per AWS Well-Architected |

---

## Cleanup — Tear Down Everything

Run in order. Commands are safe even if resources do not exist.

### Console Cleanup Steps

1. **ECR images:** ECR → `finedge/ledger-api` → Images → select all →
   **Delete** → type `delete` → confirm
2. **ECR repository:** Actions → **Delete repository** → type name → confirm
3. **Pull-through cache repo:** ECR → Repositories → `ecr-public/nginx/nginx`
   → Actions → **Delete repository** → confirm
4. **Pull-through cache rule:** ECR → Features & Settings → Pull through cache
   → select `ecr-public` → **Actions → Delete**
5. **Inspector:** Inspector → Settings → **General** → **Disable Inspector**
   → confirm (stops scanning charges)
6. **IAM group:** IAM → User groups → `finedge-developers` →
   Permissions → detach `FinEdgeECRPushPolicy` → then **Delete group**
7. **IAM policy:** IAM → Policies → `FinEdgeECRPushPolicy` → **Delete**

### CLI Cleanup

```bash
# 1. Delete all images
aws ecr batch-delete-image \
  --repository-name "$REPO_NAME" \
  --image-ids "$(aws ecr list-images \
    --repository-name "$REPO_NAME" \
    --query 'imageIds[*]' --output json)" \
  --region "$AWS_REGION" 2>/dev/null || echo "No images"

# 2. Delete ECR repository
aws ecr delete-repository \
  --repository-name "$REPO_NAME" --force --region "$AWS_REGION"

# 3. Delete pull-through cache repository
aws ecr delete-repository \
  --repository-name "ecr-public/nginx/nginx" \
  --force --region "$AWS_REGION" 2>/dev/null || echo "Not found"

# 4. Delete pull-through cache rule
aws ecr delete-pull-through-cache-rule \
  --ecr-repository-prefix "ecr-public" \
  --region "$AWS_REGION" 2>/dev/null || echo "Not found"

# 5. Disable Inspector
aws inspector2 disable --resource-types ECR --region "$AWS_REGION"

# 6. Detach policy and delete group
aws iam detach-group-policy \
  --group-name finedge-developers \
  --policy-arn "arn:aws:iam::${AWS_ACCOUNT_ID}:policy/FinEdgeECRPushPolicy"
aws iam delete-group --group-name finedge-developers

# 7. Delete IAM policy
aws iam delete-policy \
  --policy-arn "arn:aws:iam::${AWS_ACCOUNT_ID}:policy/FinEdgeECRPushPolicy"

# 8. Remove local images
docker rmi "${ECR_REGISTRY}/${REPO_NAME}:v1.0.0" 2>/dev/null
docker rmi "${ECR_REGISTRY}/${REPO_NAME}:v1.0.1" 2>/dev/null
docker rmi "${ECR_REGISTRY}/${REPO_NAME}:latest" 2>/dev/null
docker rmi "${ECR_REGISTRY}/ecr-public/nginx/nginx:1.27" 2>/dev/null

echo "Cleanup complete."
```

### Verify Cleanup

```bash
aws ecr describe-repositories \
  --query 'repositories[?contains(repositoryName, `finedge`)].repositoryName' \
  --output text
# Expected: (empty)

aws inspector2 batch-get-account-status \
  --query 'accounts[0].resourceState.ecr.status' --output text
# Expected: DISABLED or DISABLING
```

---


## Quick CLI Reference

| What you need | Command |
|---|---|
| Authenticate Docker to ECR | `aws ecr get-login-password --region $AWS_REGION \| docker login --username AWS --password-stdin $ECR_REGISTRY` |
| List images in a repo | `aws ecr list-images --repository-name <repo>` |
| Describe images with details | `aws ecr describe-images --repository-name <repo> --output table` |
| Check scanning config | `aws ecr get-registry-scanning-configuration` |
| Check lifecycle policy | `aws ecr get-lifecycle-policy --repository-name <repo>` |
| Check active AWS identity | `aws sts get-caller-identity` |
| Delete all images (cleanup) | `aws ecr batch-delete-image --repository-name <repo> --image-ids "$(aws ecr list-images --repository-name <repo> --query 'imageIds[*]' --output json)"` |

---

## What's Next

**Demo 03: ECS Architecture — Components, Networking, High Availability & Scaling**

Before running your first ECS task, read Demo 03. It explains everything
ECS is doing under the hood when you create a cluster, register a task
definition, and run a Fargate task — the control plane, the data plane,
awsvpc networking, the ECS Agent, capacity providers, and the task lifecycle.
Demo 03 has no AWS resources to create. It is a pure concepts and architecture
reference that makes every field in the Demo 04 console forms make immediate sense.

The `finedge/ledger-api:v1.0.0` image pushed to ECR in this demo is the image
used in Demo 04 as the first task definition.
