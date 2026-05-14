# Demo 04: ECS Fargate — First Task, Cluster, Networking & Logs

## Overview

In Demo 02 we pushed `finedge/ledger-api:v1.0.0` to ECR. That image is sitting
in the registry doing nothing. In this demo we give it a home — a running ECS
Fargate task that is live, reachable, and writing logs to CloudWatch.

**Real-world scenario:**
The FinEdge platform team has built and pushed the ledger-api image. Now the
first engineer on the team needs to prove the container actually runs correctly
on AWS before the team builds anything on top of it. No load balancer yet, no
auto scaling — just a task running and serving traffic from its public IP so
you can confirm the image, task definition, networking, IAM, and logging all
work correctly end to end.

This is the pattern every ECS adoption follows: standalone task first, then
service, then load balancer. Skipping straight to a service makes debugging
much harder when something goes wrong.

**What this demo covers:**

- What ECS is and how it relates to Kubernetes — mapped to concepts you know
- ECS cluster — what it is, what it does, what it does not do
- Task definition — the blueprint; every required field explained with Why
- IAM Task Execution Role vs IAM Task Role — the difference most people get wrong
- Fargate networking — awsvpc mode, ENI per task, public IP assignment
- VPC and security group design for a task serving direct test traffic
- CloudWatch log group — where Fargate task stdout goes and why
- How to read ECS task lifecycle states
- Running a standalone task and connecting to it for verification
- Reading container logs from CloudWatch
- ECS Exec — connecting directly to a running Fargate container without SSH
- Cost boundaries — where Fargate billing starts and stops

> **What carries forward:** The cluster, IAM role, log group, and task
> definition created in this demo are used directly in Demo 05 and beyond.
> The cleanup section at the end only removes what is unique to this demo.

---

## ECS in the Container Ecosystem — Mapping to What You Know

If you know Kubernetes, ECS maps directly. If you are new to both, this
section is the fastest path to understanding what each component does.

```
┌──────────────────────────┬──────────────────────────────────────────────┐
│  Kubernetes              │  AWS ECS Equivalent                          │
├──────────────────────────┼──────────────────────────────────────────────┤
│  Cluster                 │  ECS Cluster                                 │
│  · logical grouping of   │  · logical grouping of tasks and services    │
│    nodes and workloads   │  · does NOT provision compute by itself      │
├──────────────────────────┼──────────────────────────────────────────────┤
│  Pod spec (YAML)         │  Task Definition (JSON)                      │
│  · blueprint for a pod   │  · blueprint for a task                      │
│  · containers, resources │  · containers, CPU, memory, IAM, networking  │
│  · versioned             │  · versioned (revision 1, 2, 3...)           │
├──────────────────────────┼──────────────────────────────────────────────┤
│  Pod                     │  ECS Task                                    │
│  · running instance of   │  · running instance of a task definition     │
│    a pod spec            │  · one or more containers                    │
│  · ephemeral             │  · ephemeral by default                      │
├──────────────────────────┼──────────────────────────────────────────────┤
│  Deployment              │  ECS Service                                 │
│  · manages N pod replicas│  · manages N task replicas                   │
│  · rolling updates       │  · rolling or blue/green updates             │
│  · self-healing          │  · self-healing (restarts failed tasks)       │
│                          │  (covered in Demo 05)                        │
├──────────────────────────┼──────────────────────────────────────────────┤
│  Managed Node Group      │  Fargate (launch type)                       │
│  · managed EC2 nodes     │  · serverless compute — no nodes to manage   │
│  · you choose node type  │  · you specify CPU + memory per task         │
├──────────────────────────┼──────────────────────────────────────────────┤
│  kubectl run / apply     │  aws ecs run-task / console Run Task         │
│  · imperative/declarative│  · console or CLI task launch                │
├──────────────────────────┼──────────────────────────────────────────────┤
│  kubectl exec            │  ECS Exec (aws ecs execute-command)          │
│  · shell into a pod      │  · shell into a running Fargate container    │
├──────────────────────────┼──────────────────────────────────────────────┤
│  ServiceAccount          │  IAM Task Role                               │
│  · RBAC for pod          │  · IAM role for the running container        │
│  · IRSA on EKS           │  · any AWS SDK call uses this role           │
├──────────────────────────┼──────────────────────────────────────────────┤
│  kubelet                 │  ECS Agent                                   │
│  · runs on each node     │  · runs on EC2 launch type only              │
│  · manages pod lifecycle │  · Fargate: AWS manages this — invisible     │
├──────────────────────────┼──────────────────────────────────────────────┤
│  kubectl logs            │  CloudWatch Logs (awslogs driver)            │
│  · streams pod stdout    │  · Fargate stdout → CloudWatch log group     │
└──────────────────────────┴──────────────────────────────────────────────┘
```

### Three Critical Differences from Kubernetes

**1. No Nodes to Manage with Fargate**

```
Kubernetes (self-managed or EKS with EC2 nodes):
  You provision nodes (EC2 instances)
  You manage node capacity (over-provision or use Cluster Autoscaler)
  You patch node OS and kubelet
  Pods are scheduled onto nodes by the scheduler
  Node goes down → pods need to be rescheduled

ECS with Fargate:
  No nodes — AWS provisions micro-VMs per task behind the scenes
  You declare CPU and memory per task (e.g. 256 CPU units, 512 MB)
  AWS provisions exactly enough compute for that task
  Task goes down → it simply stops; restart it or use a Service
  You patch nothing — AWS maintains the underlying infrastructure
```

**2. Task Definition Versioning — Immutable Revisions**

```
Kubernetes Deployment:
  You edit the YAML and apply it
  Previous state visible only via git history or kubectl rollout history
  The YAML itself is mutable (can be overwritten in place)

ECS Task Definition:
  Every registration creates an immutable new revision
  finedge-ledger-api:1 → first registration
  finedge-ledger-api:2 → you changed something → new revision
  finedge-ledger-api:1 is still there, unchanged — can roll back to it
  You can never edit an existing revision — only create new ones
  Treat revisions like git commits: immutable, versioned, rollback-capable
```

**3. Networking — awsvpc Gives Every Task Its Own ENI**

```
Kubernetes (bridge/host network):
  Multiple pods share one node's network interface
  Pod-to-pod on same node: via virtual bridge (no real network hop)
  Pod traffic exits through the node's IP + iptables rules

ECS Fargate (awsvpc — mandatory):
  Every task gets its own Elastic Network Interface (ENI)
  The task has its own private IP address in your VPC subnet
  Traffic from the task exits through that dedicated ENI
  Security group attached directly to the task (not the host)
  Same security group model as EC2 instances — no iptables magic

  Benefit: security groups per task, not per host
  Benefit: VPC Flow Logs show per-task traffic
  Benefit: no port conflicts — each task has its own IP
  Tradeoff: /24 subnet = max 251 simultaneous tasks (use multiple subnets)
```

---

## ECS Components Deep Dive

### What an ECS Cluster Actually Is

```
Common misconception:
  "I created a cluster — now I have compute to run containers"

Reality:
  An ECS cluster is a logical namespace — nothing more.
  Creating a cluster provisions no compute, no servers, no instances.
  It is a container for:
    · Tasks (running containers)
    · Services (managed groups of tasks)
    · Capacity providers (Fargate or EC2)
    · Service Connect namespace (for service-to-service communication)

  Kubernetes equivalent:
    A cluster in Kubernetes has a control plane + nodes
    An ECS cluster has neither — it is purely a grouping construct

  Where the compute comes from:
    Fargate: AWS provisions serverless compute per task on demand
    EC2: you add EC2 instances to the cluster (Demo 08)
```

### What a Task Definition Is — Every Required Field Explained

A task definition is a JSON blueprint — immutable once registered.
Think of it as a `docker run` command expressed as a versioned document.

```
┌─────────────────────────────────────────────────────────────────────┐
│  Task Definition: finedge-ledger-api:1                              │
│                                                                     │
│  family             → "finedge-ledger-api"  (name across revisions) │
│  revision           → :1  (auto-assigned, immutable)                │
│  requiresCompatibilities → ["FARGATE"]  (locks to Fargate)          │
│  networkMode        → "awsvpc"  (required for Fargate)              │
│  cpu                → "256"  (0.25 vCPU — minimum for Fargate)      │
│  memory             → "512"  (512 MB — minimum for Fargate)         │
│  executionRoleArn   → ecsTaskExecutionRole  (pulls image, logs)     │
│  taskRoleArn        → (empty for now — no AWS API calls from app)   │
│  runtimePlatform    → LINUX / X86_64                                │
│                                                                     │
│  containerDefinitions:                                              │
│    name             → "ledger-api"                                  │
│    image            → <ecr-uri>/finedge/ledger-api:v1.0.0           │
│    essential        → true  (task stops if this container stops)    │
│    portMappings     → containerPort: 3000                           │
│    logConfiguration → awslogs driver → /ecs/finedge-ledger-api      │
│    restartPolicy    → enabled (restarts container, not whole task)  │
└─────────────────────────────────────────────────────────────────────┘
```

### Task Execution Role vs Task Role — The Difference Everyone Gets Wrong

This is the most commonly confused IAM concept in ECS:

```
┌─────────────────────────────────────────────────────────────────────┐
│  IAM TASK EXECUTION ROLE (ecsTaskExecutionRole)                     │
│                                                                     │
│  Used by: ECS Agent / Fargate infrastructure (NOT your app code)    │
│  When:    Before and during task startup                            │
│                                                                     │
│  What it does:                                                      │
│    ecr:GetAuthorizationToken  → authenticate to ECR                 │
│    ecr:BatchGetImage          → pull your container image           │
│    ecr:GetDownloadUrlForLayer → download image layers               │
│    logs:CreateLogGroup        → create CloudWatch log group         │
│    logs:CreateLogStream       → create log stream                   │
│    logs:PutLogEvents          → write container stdout to CW        │
│    secretsmanager:GetSecretValue → inject secrets at startup        │
│                                                                     │
│  Kubernetes equivalent:                                             │
│    The kubelet's IAM role — what the node agent uses to pull images │
│    This is NOT the pod's identity; it is the infrastructure's       │
└─────────────────────────────────────────────────────────────────────┘

┌─────────────────────────────────────────────────────────────────────┐
│  IAM TASK ROLE (your app's role)                                    │
│                                                                     │
│  Used by: Your application code running inside the container        │
│  When:    While the container is running                            │
│                                                                     │
│  What it does:                                                      │
│    Whatever your app needs: DynamoDB, S3, SQS, Secrets Manager...   │
│    The AWS SDK inside your container uses this role automatically   │
│    via the ECS credential provider (similar to IMDS on EC2)         │
│                                                                     │
│  This demo: no task role (app makes no AWS API calls)               │
│  Demo 05: add task role for Secrets Manager access                  │
│                                                                     │
│  Kubernetes equivalent:                                             │
│    IRSA (IAM Roles for Service Accounts) on EKS                     │
│    The pod's identity for calling AWS services                      │
└─────────────────────────────────────────────────────────────────────┘

WRONG mental model (very common):
  "The execution role is what my app uses to call AWS"
  → NO. Your app uses the task role.

CORRECT mental model:
  Execution role = the plumber (sets up pipes before water flows)
  Task role      = the water (what flows through once running)

Real symptom of getting this wrong:
  App in container gets AccessDenied calling DynamoDB
  Wrong fix: Add DynamoDB permissions to ecsTaskExecutionRole
  Correct fix: Create a task role with DynamoDB permissions
               Set taskRoleArn in the task definition
```

### Fargate Networking — awsvpc Mode Under the Hood

```
When you run a Fargate task, this happens at the networking level:

Step 1: ECS selects the subnet you specified
Step 2: AWS creates an Elastic Network Interface (ENI) in that subnet
Step 3: The ENI gets a private IP from the subnet's CIDR range
Step 4: If "Auto-assign public IP = ENABLED", the ENI also gets a public IP
Step 5: The task's security group is attached to this ENI
Step 6: Your container runs, traffic flows through this ENI

Result:
  Task private IP: 10.0.1.45     (from your subnet — changes on restart)
  Task public IP:  54.198.x.x   (if enabled — ephemeral, changes on restart)
  Security group:  sg-0abc123   (directly on the ENI, not a host)

Fargate task ENI lifecycle:
  Task PROVISIONING → ENI created, IP assigned
  Task RUNNING      → ENI active, traffic flowing
  Task STOPPED      → ENI deleted, IP released back to subnet pool
  Next task start   → different IP assigned (not guaranteed same IP)

  → Never hardcode the task IP.
  → In Demo 05 we add an ALB which gives a stable DNS name.
```

### Log Driver — awslogs — How Container Stdout Reaches CloudWatch

```
Without log configuration:
  Container writes to stdout/stderr
  Fargate captures it temporarily
  It disappears when the task stops — no persistence, no debugging

With awslogs log driver:
  Container writes to stdout/stderr
  Fargate log driver intercepts every line
  Sends to CloudWatch Logs via HTTPS (using execution role permissions)
  Stored for the retention period you configured (7 days in this demo)
  Visible in CloudWatch console immediately — searchable and filterable

Log structure:
  Log group:  /ecs/finedge-ledger-api        (one per task family)
  Log stream: ecs/ledger-api/<task-id>       (one per task instance)

Log driver mode — CRITICAL change June 25 2025:
  Before June 25 2025: default was BLOCKING
    → if CloudWatch is slow, your container BLOCKS waiting to write logs
    → high-traffic apps can stall because of log backpressure

  After June 25 2025: default is NON-BLOCKING
    → logs buffered in memory (max-buffer-size controls how much)
    → container never blocks on logging
    → if buffer fills: oldest log lines dropped

  Best practice: always set explicitly — never rely on default
    "mode": "non-blocking"
    "max-buffer-size": "25m"
```

---

## Architecture

```
┌──────────────────────────────────────────────────────────────────────┐
│                     AWS Account (us-east-1)                          │
│                                                                      │
│  ┌─────────────────── ECR ─────────────────────────────────────┐    │
│  │  finedge/ledger-api:v1.0.0  (from Demo 02)                  │    │
│  └─────────────────────────────────────────────────────────────┘    │
│                          │ image pull (HTTPS 443)                    │
│                          ▼                                           │
│  ┌─────────────────── VPC (default) ───────────────────────────┐    │
│  │                                                             │    │
│  │  ┌─────────── Public Subnet (us-east-1a) ───────────────┐   │    │
│  │  │                                                       │   │    │
│  │  │  ┌─────────────────────────────────────────────────┐  │   │    │
│  │  │  │  ECS Fargate Task                               │  │   │    │
│  │  │  │                                                 │  │   │    │
│  │  │  │  Container: ledger-api                          │  │   │    │
│  │  │  │  Image:     finedge/ledger-api:v1.0.0           │  │   │    │
│  │  │  │  Port:      3000                                │  │   │    │
│  │  │  │  CPU:       256 units (0.25 vCPU)               │  │   │    │
│  │  │  │  Memory:    512 MB                              │  │   │    │
│  │  │  │                                                 │  │   │    │
│  │  │  │  ENI private IP:  10.0.x.y                      │  │   │    │
│  │  │  │  ENI public IP:   54.x.x.x  (for ECR pull)      │  │   │    │
│  │  │  └─────────────────────────────────────────────────┘  │   │    │
│  │  │                                                       │   │    │
│  │  │  Security group: finedge-task-sg                      │   │    │
│  │  │  Inbound:  TCP 3000 from your IP only                 │   │    │
│  │  │  Outbound: All (HTTPS 443 for ECR pull, CW logs)      │   │    │
│  │  └───────────────────────────────────────────────────────┘   │    │
│  └─────────────────────────────────────────────────────────────┘    │
│                          │ stdout (HTTPS 443)                        │
│                          ▼                                           │
│  ┌─────────────── CloudWatch Logs ─────────────────────────────┐    │
│  │  Log group:  /ecs/finedge-ledger-api  (7-day retention)     │    │
│  │  Log stream: ecs/ledger-api/<task-id>                       │    │
│  └─────────────────────────────────────────────────────────────┘    │
│                                                                      │
│  ┌─────────────── IAM ─────────────────────────────────────────┐    │
│  │  ecsTaskExecutionRole                                        │    │
│  │    AmazonECSTaskExecutionRolePolicy (AWS managed)            │    │
│  │    Trusted entity: ecs-tasks.amazonaws.com                   │    │
│  │    Allows: ECR image pull + CloudWatch log writes            │    │
│  └─────────────────────────────────────────────────────────────┘    │
│                                                                      │
│  ┌─────────────── ECS ─────────────────────────────────────────┐    │
│  │  Cluster:          finedge-cluster                           │    │
│  │  Task definition:  finedge-ledger-api:1                      │    │
│  │  Task:             1 running Fargate task (standalone)       │    │
│  └─────────────────────────────────────────────────────────────┘    │
└──────────────────────────────────────────────────────────────────────┘
```

---

## Prerequisites

### Required Tools

| Tool | Version | Why needed | Install |
|---|---|---|---|
| AWS CLI | v2.34+ | ECS, IAM, and CloudWatch commands | [Official installer](https://docs.aws.amazon.com/cli/latest/userguide/getting-started-install.html) |
| curl | any | Test running task endpoints | Pre-installed on macOS/Linux |
| Session Manager plugin | latest | Required for ECS Exec | [Install guide](https://docs.aws.amazon.com/systems-manager/latest/userguide/session-manager-working-with-install-plugin.html) |

### Before You Start — Checklist

```
□ Demo 02 complete: finedge/ledger-api:v1.0.0 exists in ECR
□ AWS CLI configured: aws configure (region: us-east-1)
□ Default VPC exists in us-east-1 (present by default in all accounts)
□ At least one public subnet in us-east-1 (part of default VPC)
□ Environment variables from Demo 01&02 still set, or re-run Step 1 below
```

### Verify the ECR Image Exists

```bash
aws ecr describe-images \
  --repository-name "finedge/ledger-api" \
  --image-ids imageTag=v1.0.0 \
  --query 'imageDetails[0].{Tag:imageTags[0],Digest:imageDigest}' \
  --output table
```

**Expected output:**
```
------------------------------------------------------
|                  DescribeImages                    |
+--------+-------------------------------------------+
|  Tag   |  v1.0.0                                   |
|  Digest|  sha256:6be0794aeecc...                   |
+--------+-------------------------------------------+
```

---

## Lab Objectives

By the end of this demo, you will be able to:

1. ✅ Explain what an ECS cluster is and what it does NOT provision
2. ✅ Create the IAM Task Execution Role and clearly distinguish it from the Task Role
3. ✅ Create a CloudWatch log group with explicit retention for Fargate output
4. ✅ Create an ECS cluster with Fargate as the default capacity provider
5. ✅ Create a security group scoped to your IP for direct task testing
6. ✅ Create a Fargate task definition with all required fields and the Why explained
7. ✅ Run a standalone Fargate task and trace it through all lifecycle states
8. ✅ Verify the task by hitting both API endpoints directly
9. ✅ Read container logs from the CloudWatch console and CLI
10. ✅ Use ECS Exec to open a shell directly into the running container
11. ✅ Stop the task and perform a targeted cleanup (keeping carry-forward resources)

---

## Directory Structure

```
aws-ecs/
└── 02-ecs-fargate-first-task/
    ├── README.md                              ← this file
    └── src/
        ├── task-definitions/
        │   └── finedge-ledger-api.json        ← task definition JSON reference
        └── policies/
            └── ecs-execution-role-trust.json  ← trust policy for execution role
```

---

## Step 1: Set Environment Variables

```bash
export AWS_REGION="us-east-1"
export AWS_ACCOUNT_ID=$(aws sts get-caller-identity --query Account --output text)
export ECR_REGISTRY="${AWS_ACCOUNT_ID}.dkr.ecr.${AWS_REGION}.amazonaws.com"
export CLUSTER_NAME="finedge-cluster"
export TASK_FAMILY="finedge-ledger-api"
export LOG_GROUP="/ecs/finedge-ledger-api"

echo "Account  : $AWS_ACCOUNT_ID"
echo "Registry : $ECR_REGISTRY"
echo "Cluster  : $CLUSTER_NAME"
```

**Expected output:**
```
Account  : 165015980598
Registry : 165015980598.dkr.ecr.us-east-1.amazonaws.com
Cluster  : finedge-cluster
```

> If `AWS_ACCOUNT_ID` is empty, run `aws configure` first.

---

## Step 2: Create the IAM Task Execution Role

The Task Execution Role is used by the Fargate infrastructure — not your
application code. It gives Fargate permission to pull the container image
from ECR and write logs to CloudWatch on your behalf before and during
task startup.

> **This role is reused in all subsequent demos.** It is created once here
> and referenced in every task definition in this demo series.

### 2a — Why This Role Is Mandatory

```
Without the execution role, Fargate cannot:
  · Authenticate to ECR to pull finedge/ledger-api:v1.0.0
  · Create the CloudWatch log stream /ecs/finedge-ledger-api
  · Write your container's stdout to CloudWatch

The execution role is mandatory for every Fargate task.
One role can be shared across many task definitions — which is
why we create it once here and reuse it throughout all demos.
```

### 2b — Create the Role via Console

**Navigate to:** AWS Console → IAM → left sidebar → **Roles** →
**Create role** (top right)

**Step 1 — Select trusted entity:**

| Field | Value | Why |
|---|---|---|
| Trusted entity type | **AWS service** | This role is assumed by an AWS service, not a person |
| Use case | **Elastic Container Service** | Filters to ECS-specific use cases |
| Specific use case | **Elastic Container Service Task** | Sets trust principal to `ecs-tasks.amazonaws.com` |

> **Why "Elastic Container Service Task" specifically?**
> The generic "Elastic Container Service" use case is for the ECS control
> plane itself. The "Task" sub-option creates a trust policy that allows
> `ecs-tasks.amazonaws.com` to assume the role — the correct principal for
> both task execution roles and task roles.

Click **Next**.

**Step 2 — Add permissions:**

In the search box, type `AmazonECSTaskExecutionRolePolicy` and select it.

This AWS managed policy grants exactly the permissions needed:
```
ecr:GetAuthorizationToken         → authenticate Docker to ECR
ecr:BatchCheckLayerAvailability   → verify image layers before pull
ecr:GetDownloadUrlForLayer        → get signed URLs to download layers
ecr:BatchGetImage                 → pull the container image
logs:CreateLogStream              → create per-task log stream
logs:PutLogEvents                 → write container stdout to CloudWatch
```

Click **Next**.

**Step 3 — Name the role:**

| Field | Value | Why |
|---|---|---|
| Role name | `ecsTaskExecutionRole` | Standard name — used by convention across demos |
| Description | `Allows ECS tasks to pull ECR images and write CloudWatch logs` | |

Click **Create role**.

### 2c — Verify the Role Was Created

**Navigate to:** IAM → Roles → search `ecsTaskExecutionRole` → click the role

Confirm the Summary tab shows:
```
Role name:     ecsTaskExecutionRole
Trusted entities:  AWS service: ecs-tasks.amazonaws.com

Permissions policies (1):
  AmazonECSTaskExecutionRolePolicy   AWS managed
```

**Via CLI:**
```bash
aws iam get-role \
  --role-name ecsTaskExecutionRole \
  --query 'Role.{Name:RoleName,ARN:Arn}' \
  --output table
```

**Expected output:**
```
---------------------------------------------------------------------------
|                               GetRole                                   |
+------+------------------------------------------------------------------+
| ARN  |  arn:aws:iam::165015980598:role/ecsTaskExecutionRole             |
| Name |  ecsTaskExecutionRole                                            |
+------+------------------------------------------------------------------+
```

---

## Step 3: Create the CloudWatch Log Group

Fargate sends your container's stdout to a CloudWatch log group. Creating it
explicitly gives you control over retention period and ensures the task starts
cleanly without needing `logs:CreateLogGroup` permission on the execution role.

> **This log group is reused in all subsequent demos.** Do not delete it
> in the cleanup at the end of this demo.

### 3a — Create the Log Group via Console

**Navigate to:** AWS Console → CloudWatch → left sidebar → **Logs** →
**Log groups** → **Create log group** (top right)

| Field | Value | Why |
|---|---|---|
| Log group name | `/ecs/finedge-ledger-api` | Convention: `/ecs/<task-family>` — makes filtering easy |
| Retention setting | **1 week (7 days)** | Sufficient for demo; production: match compliance requirement |

Click **Create**.

> **Why set retention explicitly?**
> Without a retention policy, logs accumulate indefinitely and cost
> $0.03/GB/month in storage. For a learning demo, 7 days is sufficient.
> For production: 30 days for standard operational logs,
> 90+ days for compliance-sensitive services.

### 3b — Verify the Log Group

**Navigate to:** CloudWatch → Log groups

Confirm `/ecs/finedge-ledger-api` appears in the list with Retention: 7 days.

**Via CLI:**
```bash
aws logs describe-log-groups \
  --log-group-name-prefix "/ecs/finedge" \
  --query 'logGroups[*].{Name:logGroupName,Retention:retentionInDays}' \
  --output table
```

**Expected output:**
```
---------------------------------------------------
|               DescribeLogGroups                 |
+---------------------------+---------------------+
|  Name                     |  Retention          |
+---------------------------+---------------------+
|  /ecs/finedge-ledger-api  |  7                  |
+---------------------------+---------------------+
```

---

## Step 4: Create the ECS Cluster

The cluster is a logical namespace — it costs nothing to create and provisions
no compute of any kind.

> **This cluster is reused in all subsequent demos.** Do not delete it in
> the cleanup at the end of this demo.

### 4a — Create via Console

**Navigate to:** AWS Console → ECS → left sidebar → **Clusters** →
**Create cluster** (top right)

| Field | Value | Why |
|---|---|---|
| Cluster name | `finedge-cluster` | Used in all subsequent demos — consistent naming |
| Infrastructure | ✅ **AWS Fargate (serverless)** | Serverless compute — no EC2 to manage |
| Container Insights | Leave default (off) | Covered with detail in Demo 11 |

> **Infrastructure options visible on this page:**
> - AWS Fargate (serverless) ← select this
> - Amazon EC2 instances ← covered in Demo 08
> - External instances using ECS Anywhere ← for on-premises hybrid setups
>
> Selecting Fargate here does NOT lock the cluster to Fargate only.
> You can add EC2 capacity providers to the same cluster later.
> It simply sets FARGATE as the default capacity provider.

Click **Create**.

### 4b — Confirm Cluster Is Active

After creation you land on the cluster detail page:

```
Cluster: finedge-cluster
Status:  ACTIVE

Tabs:
  Services (0)      ← empty now, populated in Demo 05
  Tasks (0)         ← empty now, populated when we run a task
  Infrastructure    ← shows FARGATE and FARGATE_SPOT capacity providers
  Metrics           ← Container Insights dashboard (off until Demo 11)
  Scheduled tasks   ← EventBridge-triggered tasks (Demo 12)
  Tags
```

**Via CLI:**
```bash
aws ecs describe-clusters \
  --clusters "$CLUSTER_NAME" \
  --query 'clusters[0].{Name:clusterName,Status:status,Tasks:runningTasksCount}' \
  --output table
```

**Expected output:**
```
-----------------------------------------------------
|               DescribeClusters                    |
+---------+--------------------+--------------------+
| Name    |  finedge-cluster   |                    |
| Status  |  ACTIVE            |                    |
| Tasks   |  0                 |                    |
+---------+--------------------+--------------------+
```

---

## Step 5: Create the Security Group for the Fargate Task

In Fargate with awsvpc networking, the security group attaches directly to the
task's ENI — not to a host. This means security group rules apply at the task
level, not the instance level.

### 5a — Get the Default VPC ID

**Navigate to:** AWS Console → VPC → **Your VPCs**

Identify the row marked **Default VPC: Yes** and note the VPC ID (e.g. `vpc-0abc123def456`).

**Via CLI:**
```bash
export VPC_ID=$(aws ec2 describe-vpcs \
  --filters "Name=is-default,Values=true" \
  --query 'Vpcs[0].VpcId' \
  --output text)
echo "Default VPC: $VPC_ID"
```

### 5b — Create the Security Group

**Navigate to:** EC2 → Security Groups → **Create security group** (top right)

| Field | Value | Why |
|---|---|---|
| Security group name | `finedge-task-sg` | Identifies this as the task-level SG |
| Description | `Security group for finedge ECS Fargate tasks` | |
| VPC | Select the default VPC | Must match the subnet where the task runs |

**Inbound rules — click Add rule:**

| Type | Protocol | Port | Source | Why |
|---|---|---|---|---|
| Custom TCP | TCP | 3000 | **My IP** | Allows only your machine to reach the API for testing |

> **Why "My IP" and not 0.0.0.0/0?**
> The task has a public IP (needed to pull images from ECR without a VPC
> endpoint). If port 3000 is open to the world, your API is publicly
> accessible to anyone. "My IP" restricts access to your current IP only.
>
> In Demo 05 we replace this with an ALB — tasks move to private subnets,
> port 3000 becomes accessible only from the ALB's security group, and the
> task has no public IP at all. The current approach is deliberately
> simplified for first-task validation only.

**Outbound rules — leave as default (All traffic → 0.0.0.0/0):**

This allows HTTPS 443 outbound for ECR image pull and CloudWatch log writes.

Click **Create security group**.

### 5c — Note the Security Group ID

**On the security group detail page**, note the Security group ID
(e.g. `sg-0abc123def456`).

**Via CLI:**
```bash
export SG_ID=$(aws ec2 describe-security-groups \
  --filters "Name=group-name,Values=finedge-task-sg" \
  --query 'SecurityGroups[0].GroupId' \
  --output text)
echo "Security Group: $SG_ID"
```

---

## Step 6: Create the Task Definition

The task definition is the blueprint for your container — a versioned,
immutable JSON document that describes exactly what to run and how.

### 6a — Open the Create Task Definition Form

**Navigate to:** ECS → left sidebar → **Task definitions** →
**Create new task definition** (orange button, top right)

Two options appear:
- **Create new task definition** ← use this — the guided form
- **Create new task definition with JSON** ← use for future revisions once
  familiar with the structure

### 6b — Infrastructure Requirements Section

| Field | Value | Why |
|---|---|---|
| Task definition family | `finedge-ledger-api` | Family name — shared across all revisions |
| Launch type | **AWS Fargate** | Serverless compute — no EC2 instances to manage |
| Operating system / Architecture | **Linux / X86_64** | Our node:22-alpine image is linux/amd64 |
| Task size — CPU | **0.25 vCPU** | Minimum for Fargate; sufficient for a Node.js REST API |
| Task size — Memory | **0.5 GB** | Minimum at 0.25 vCPU; 512 MB for a small Express app |
| Task role | *(leave blank)* | Our app makes no AWS API calls — no task role needed yet |
| Task execution role | **ecsTaskExecutionRole** | Mandatory: ECR pull + CloudWatch log writes |

> **Fargate valid CPU/Memory combinations (not all combinations work):**
> 0.25 vCPU → 0.5, 1, 2 GB memory
> 0.5 vCPU  → 1, 2, 3, 4 GB memory
> 1 vCPU    → 2–8 GB memory (in 1 GB increments)
>
> **Pricing:** 0.25 vCPU × $0.04048/hr + 0.5 GB × $0.004445/hr = ~$0.012/hr

### 6c — Container Section — Click "Add container"

| Field | Value | Why |
|---|---|---|
| Name | `ledger-api` | Container name within the task |
| Image URI | `$AWS_ACCOUNT_ID.dkr.ecr.us-east-1.amazonaws.com/finedge/ledger-api:v1.0.0` | Full ECR URI — always pin to a version tag |
| Essential container | ✅ Yes (default) | If this container stops or crashes, the task stops |
| Port mappings — Container port | `3000` | The port our app listens on |
| Port mappings — Protocol | TCP | HTTP/REST traffic |
| Port mappings — Port name | `ledger-api-3000-tcp` | Used by ECS Service Connect in Demo 09 |

> **Why never use `:latest` in task definitions?**
> With `:latest`, every task restart may pull a different image if the tag
> was updated between restarts. Task revision 1 might run different code at
> 9 AM vs 9 PM. Always pin to a specific version tag. Combined with ECR
> immutable tags from Demo 02, `v1.0.0` is guaranteed to always mean the
> same image digest — reproducible, auditable, rollback-capable.

### 6d — HealthCheck Section — Click "Add health check"

| Field | Value | Why |
|---|---|---|
| Command | `CMD-SHELL, curl -f http://localhost:3000/health \|\| exit 1` | ECS uses this to determine if the container is alive |
| Interval | `30` | Seconds between health checks |
| Timeout | `5` | Seconds before a check is considered failed |
| Start period | `10` | Grace period: checks run but failures don't count for 10s after start |
| Retries | `3` | Consecutive failures before marking the container unhealthy |

> **Container health check vs ALB health check — not the same:**
> This check is evaluated by ECS itself. If it fails, the `restartPolicy`
> restarts the container without replacing the whole task.
> In Demo 05 we add an ALB with its own health check — they work independently.

### 6e — Logging Section

| Field | Value | Why |
|---|---|---|
| Log collection | ✅ Use log collection | Enables the awslogs driver |
| Log driver | **awslogs** | Native CloudWatch Logs integration — no agent needed |
| awslogs-group | `/ecs/finedge-ledger-api` | Must match the log group we created in Step 3 |
| awslogs-region | `us-east-1` | Must match your deployment region |
| awslogs-stream-prefix | `ecs` | Stream names become: `ecs/ledger-api/<task-id>` |
| awslogs-create-group | `false` | We created the group explicitly in Step 3 |
| Mode | **non-blocking** | Container never blocks on log delivery |
| Max buffer size | `25m` | 25 MB in-memory buffer before oldest lines dropped |

> **Why non-blocking mode must be set explicitly:**
> AWS changed the default from blocking to non-blocking on June 25 2025.
> Even though the default is now correct, always set it explicitly — the
> behaviour is then documented in the task definition JSON itself and not
> dependent on what the default happens to be in any given account.

Click **Create** (orange button, bottom right).

### 6f — Confirm Task Definition Was Registered

After creation you land on the task definition detail page:

```
Task definition: finedge-ledger-api
Revision: 1
Status: ACTIVE

Infrastructure requirements:
  Launch type: FARGATE
  CPU: 0.25 vCPU  |  Memory: 0.5 GB
  Operating system: Linux / X86_64
  Task execution role: ecsTaskExecutionRole

Containers:
  ledger-api
    Image: <account>.dkr.ecr.us-east-1.amazonaws.com/finedge/ledger-api:v1.0.0
    Port: 3000/tcp
    Health check: CMD-SHELL curl -f http://localhost:3000/health || exit 1
```

Click the **JSON** tab and confirm these key fields are present:

```json
{
  "family": "finedge-ledger-api",
  "networkMode": "awsvpc",
  "requiresCompatibilities": ["FARGATE"],
  "cpu": "256",
  "memory": "512",
  "executionRoleArn": "arn:aws:iam::<ACCOUNT_ID>:role/ecsTaskExecutionRole",
  "runtimePlatform": {
    "operatingSystemFamily": "LINUX",
    "cpuArchitecture": "X86_64"
  },
  "containerDefinitions": [{
    "name": "ledger-api",
    "image": "<ACCOUNT_ID>.dkr.ecr.us-east-1.amazonaws.com/finedge/ledger-api:v1.0.0",
    "essential": true,
    "portMappings": [{ "containerPort": 3000, "protocol": "tcp", "name": "ledger-api-3000-tcp" }],
    "healthCheck": {
      "command": ["CMD-SHELL", "curl -f http://localhost:3000/health || exit 1"],
      "interval": 30, "timeout": 5, "retries": 3, "startPeriod": 10
    },
    "restartPolicy": {
      "enabled": true,
      "ignoredExitCodes": [0],
      "restartAttemptPeriod": 180
    },
    "logConfiguration": {
      "logDriver": "awslogs",
      "options": {
        "awslogs-group": "/ecs/finedge-ledger-api",
        "awslogs-region": "us-east-1",
        "awslogs-stream-prefix": "ecs",
        "awslogs-create-group": "false",
        "mode": "non-blocking",
        "max-buffer-size": "25m"
      }
    }
  }]
}
```

> **`restartPolicy` explained:**
> Introduced in 2024. When enabled: if the container exits with a non-zero
> exit code (crash), ECS restarts just the container — not the whole task.
> `ignoredExitCodes: [0]` — a clean exit (exit 0) is not restarted.
> `restartAttemptPeriod: 180` — ECS gives up after repeated crashes within
> 3 minutes and marks the task STOPPED. Kubernetes equivalent: `restartPolicy: Always`.

**Via CLI:**
```bash
aws ecs describe-task-definition \
  --task-definition "$TASK_FAMILY" \
  --query 'taskDefinition.{Family:family,Rev:revision,Status:status,CPU:cpu,Memory:memory}' \
  --output table
```

**Expected output:**
```
-------------------------------------------------
|           DescribeTaskDefinition              |
+---------+--------------------------------------+
| CPU     |  256                                 |
| Family  |  finedge-ledger-api                  |
| Memory  |  512                                 |
| Rev     |  1                                   |
| Status  |  ACTIVE                              |
+---------+--------------------------------------+
```

---

## Step 7: Get Subnet ID for Task Launch

**Navigate to:** VPC → **Subnets**

Find any subnet in the default VPC where **Auto-assign public IPv4** is **Yes**.
Note the Subnet ID (format: `subnet-0abc123def456`).

**Via CLI:**
```bash
export SUBNET_ID=$(aws ec2 describe-subnets \
  --filters \
    "Name=default-for-az,Values=true" \
    "Name=availabilityZone,Values=us-east-1a" \
  --query 'Subnets[0].SubnetId' \
  --output text)
echo "Subnet: $SUBNET_ID"
```

---

## Step 8: Run the Fargate Task

### 8a — Run Task via Console

**Navigate to:** ECS → Clusters → `finedge-cluster` → **Tasks** tab →
orange dropdown button **Run new task** → select **Run new task**

**Environment section:**

| Field | Value | Why |
|---|---|---|
| Compute options | **Launch type** | Simplest option for a standalone task |
| Launch type | **FARGATE** | Serverless |
| Platform version | **LATEST** | Always use LATEST — never pin to a specific version |

> **Why LATEST and not 1.4.0 explicitly?**
> AWS controls what LATEST resolves to and guarantees no breaking changes
> within a major version. Pinning to `1.4.0` means you must manually update
> all task definitions and services when that version is deprecated.
> LATEST receives security patches automatically.

**Deployment configuration section:**

| Field | Value | Why |
|---|---|---|
| Application type | **Task** | Standalone task — no service managing it |
| Family | `finedge-ledger-api` | The task definition we created |
| Revision | **1 (LATEST)** | Only revision available |
| Desired tasks | `1` | Run a single task |

**Networking section:**

| Field | Value | Why |
|---|---|---|
| VPC | Default VPC | Must match the security group |
| Subnets | Select any **public subnet** | Needed so task can reach ECR |
| Security group | Remove default, select `finedge-task-sg` | The SG we created in Step 5 |
| Public IP | **Turned on** | Required to pull ECR image and send CloudWatch logs |

> **Why must Public IP be turned on here?**
> Without VPC Interface Endpoints for ECR and CloudWatch (production setup),
> the task must reach these services over the internet. Without a public IP
> in a public subnet, the task has no route out — it will fail to pull the
> image with a network timeout. In Demo 05 we address the production pattern
> with private subnets. Public IP here is a deliberate learning-environment
> simplification.

Click **Create** (bottom right).

### 8b — Watch the Task Lifecycle States

You are returned to the cluster Tasks tab. The task progresses through:

```
PROVISIONING
    │  ECS creates ENI, assigns private IP, allocates Fargate compute
    ▼
PENDING
    │  Fargate pulls the container image from ECR
    │  (visible in task detail: "Pulling image...")
    ▼
RUNNING
    │  Container started, health check in start period
    │  After ~30s: health check passes → HEALTHY
    ▼
(STOPPED only when you stop it manually or it crashes)
```

Click the **task ID** link to open the task detail page.
Refresh every 10–15 seconds until Status shows **RUNNING**.

**Task detail page shows:**
```
Status:           RUNNING
Started at:       May 03, 2026, 10:15:32 AM
Task definition:  finedge-ledger-api:1
Launch type:      FARGATE
Platform version: 1.4.0

Networking:
  Network mode:   awsvpc
  Private IP:     10.0.1.45     ← note this
  Public IP:      54.198.x.x   ← note this — use to test

Containers:
  ledger-api   Status: RUNNING   Health: HEALTHY  (after ~30 seconds)

Logs:   View CloudWatch logs  ← clickable link
```

**Note the Public IP** — you use it in Step 9.

---

## Step 9: Verify the Task Is Working

### 9a — Test the Health Endpoint

```bash
export TASK_IP="54.198.x.x"   # replace with your task's actual Public IP

curl http://${TASK_IP}:3000/health
```

**Expected output:**
```json
{"status":"ok","version":"1.0.0","timestamp":"2026-05-03T10:15:45.000Z"}
```

### 9b — Test the Ledger Endpoint

```bash
curl http://${TASK_IP}:3000/api/ledger
```

**Expected output:**
```json
{
  "account": "ACC-001",
  "currency": "CAD",
  "balance": 12450.75,
  "transactions": [
    {"id": "TXN-001", "amount": 500.00,  "type": "credit", "date": "2026-05-01"},
    {"id": "TXN-002", "amount": -120.50, "type": "debit",  "date": "2026-05-01"}
  ]
}
```

> **If curl times out or connection is refused:**
> Your public IP may have changed since you created the security group rule.
> Navigate to EC2 → Security Groups → `finedge-task-sg` → Inbound rules →
> Edit inbound rules → update the Source for port 3000 to **My IP**.
> Confirm your current IP at: `curl https://checkip.amazonaws.com`

### 9c — View Container Logs in CloudWatch

**Navigate to:** CloudWatch → **Log groups** → `/ecs/finedge-ledger-api`

Click on the log group name. You see one log stream:
```
Log streams:
  ecs/ledger-api/abc123def456abc123def456abc123def456abc1
```

Click the log stream. The log events show:
```
Timestamp       Message
──────────────────────────────────────────────────────
10:15:33        ledger-api v1.0.0 listening on :3000
```

The `listening on :3000` line confirms the app started successfully inside
the Fargate container and stdout is flowing to CloudWatch correctly.

**Via CLI — get the log stream name:**
```bash
aws logs describe-log-streams \
  --log-group-name "$LOG_GROUP" \
  --query 'logStreams[0].logStreamName' \
  --output text
```

### 9d — Use ECS Exec to Shell Into the Running Container

ECS Exec lets you open an interactive shell directly into the running
Fargate container — no SSH, no bastion host, no key pairs.
The Kubernetes equivalent is `kubectl exec -it <pod> -- /bin/sh`.

> **Important:** `enable-execute-command` must be set at task launch time.
> The task we launched via the console does not have it enabled. Stop the
> current task via console (Tasks tab → select task → Stop → confirm),
> then relaunch with the flag via CLI:

```bash
# Relaunch with ECS Exec enabled
export TASK_ARN=$(aws ecs run-task \
  --cluster "$CLUSTER_NAME" \
  --task-definition "$TASK_FAMILY:1" \
  --launch-type FARGATE \
  --platform-version LATEST \
  --enable-execute-command \
  --network-configuration "awsvpcConfiguration={
    subnets=[${SUBNET_ID}],
    securityGroups=[${SG_ID}],
    assignPublicIp=ENABLED
  }" \
  --query 'tasks[0].taskArn' \
  --output text)

echo "Task ARN: $TASK_ARN"
```

Wait ~30 seconds for the task to reach RUNNING, then open a shell:

```bash
aws ecs execute-command \
  --cluster "$CLUSTER_NAME" \
  --task "$TASK_ARN" \
  --container ledger-api \
  --command "/bin/sh" \
  --interactive
```

**Expected output:**
```
Starting session with SessionId: ecs-execute-command-abc123
# 
```

You are now inside the container. Verify the security and runtime:

```sh
whoami
# Expected: appuser   ← confirms non-root user from our Dockerfile

node --version
# Expected: v22.x.x  ← confirms Node.js 22 LTS

curl http://localhost:3000/health
# Expected: {"status":"ok","version":"1.0.0",...}

exit
```

> **Session Manager plugin required:**
> If you see "Session Manager plugin not found", install it first:
> https://docs.aws.amazon.com/systems-manager/latest/userguide/session-manager-working-with-install-plugin.html

---

## Verify Final State — Complete Checklist

### Console Verification

**IAM role:**
Navigate to IAM → Roles → `ecsTaskExecutionRole`
```
Trusted entities:  ecs-tasks.amazonaws.com
Permissions:       AmazonECSTaskExecutionRolePolicy  (AWS managed)
```

**CloudWatch log group:**
Navigate to CloudWatch → Log groups
```
/ecs/finedge-ledger-api   Retention: 7 days   ✅ exists
```

**ECS Cluster:**
Navigate to ECS → Clusters → `finedge-cluster`
```
Status:         ACTIVE
Running tasks:  1  (or 2 if you relaunched for ECS Exec)
```

**Task definition:**
Navigate to ECS → Task definitions → `finedge-ledger-api`
```
Active revisions: 1
Task definition family: finedge-ledger-api
Latest revision status: ACTIVE
```

**Running task:**
Navigate to ECS → Clusters → `finedge-cluster` → Tasks tab → click task
```
Status:           RUNNING
Container:        ledger-api — HEALTHY
Launch type:      FARGATE
Platform version: 1.4.0
Public IP:        54.x.x.x   (visible in Networking section)
```

**Security group:**
Navigate to EC2 → Security Groups → `finedge-task-sg`
```
Inbound rules:  TCP 3000 — Source: your IP/32
Outbound rules: All traffic — Destination: 0.0.0.0/0
```

### CLI Verification

```bash
# 1. IAM execution role exists
aws iam get-role --role-name ecsTaskExecutionRole \
  --query 'Role.RoleName' --output text
# Expected: ecsTaskExecutionRole

# 2. Log group exists with retention
aws logs describe-log-groups \
  --log-group-name-prefix "/ecs/finedge" \
  --query 'logGroups[0].{Name:logGroupName,Retention:retentionInDays}' \
  --output table

# 3. Cluster is ACTIVE
aws ecs describe-clusters \
  --clusters "$CLUSTER_NAME" \
  --query 'clusters[0].status' --output text
# Expected: ACTIVE

# 4. Task definition is registered and ACTIVE
aws ecs describe-task-definition \
  --task-definition "$TASK_FAMILY" \
  --query 'taskDefinition.status' --output text
# Expected: ACTIVE

# 5. At least one task is running
aws ecs list-tasks \
  --cluster "$CLUSTER_NAME" \
  --query 'taskArns' --output text
# Expected: one or more task ARNs
```

---

## Cost Estimate

### Per-Resource Breakdown

| Resource | Free Tier | Estimated Cost | Notes |
|---|---|---|---|
| ECS cluster | Free | $0 | Logical namespace — no charge ever |
| Fargate 0.25 vCPU | No free tier | ~$0.01012/hour | Per task |
| Fargate 0.5 GB memory | No free tier | ~$0.002223/hour | Per task |
| CloudWatch log ingestion | 5 GB/month free | $0.50/GB after | Minimal for demo |
| CloudWatch log storage | Free for 7 days | $0.03/GB/month after | Negligible |
| IAM role | Always free | $0 | |
| **1 task running 1 hour** | — | **~$0.01** | |
| **1 task running 24 hours** | — | **~$0.29** | Stop when not testing |

> **Billing rule:** Fargate billing starts exactly when the task enters
> RUNNING state and stops exactly when it enters STOPPED state.
> PROVISIONING and PENDING states are not billed.

### How to Monitor Your Fargate Spend

**Navigate to:** AWS Console → Billing → Cost Explorer → filter Service: **ECS**

### Cost Optimisation Tips

```
1. Always stop the standalone task when not actively testing.
   A forgotten task costs ~$8.76/month at 0.25 vCPU + 0.5 GB.

2. In Demo 05, the ECS Service with desiredCount=0 stops all Fargate
   tasks (no Fargate charge) while keeping service config intact.

3. Fargate Spot (covered in Demo 08) cuts cost by up to 70%.
   Use for non-critical, interruption-tolerant workloads.

4. Right-size CPU and memory using CloudWatch Container Insights
   actual consumption metrics (Demo 13) — not guesswork.
```

---

## Lessons Learned

### Fargate Tasks Have No Persistent IP — Never Hardcode It

```
Task start:   Private IP = 10.0.1.45, Public IP = 54.198.x.x
Task stop:    Both IPs released back to the pool
Task restart: Private IP = 10.0.1.67, Public IP = 3.91.y.y  ← different!
```

Both IPs are ephemeral and change on every restart. In this demo we connect
directly to the public IP for one-time verification — acceptable. In Demo 05
we add an ALB which provides a stable DNS name that never changes regardless
of how many times tasks restart. Never reference a task IP in application
config, CI/CD pipelines, or downstream services.

### The Execution Role and Task Role Serve Completely Different Principals

The execution role is used by the Fargate infrastructure before and during
startup — it is irrelevant once the container is running. Your application
code uses the task role. If your app gets `AccessDenied` calling AWS APIs,
the fix is always the task role, not the execution role.

### Platform Version LATEST Is the Only Correct Choice

Never pin to a specific platform version like `1.4.0`. AWS deprecates old
platform versions on a regular schedule and will require you to update
every task definition and service that references a pinned version.
LATEST resolves to the current stable version and receives security patches
automatically. AWS guarantees no breaking changes within LATEST updates.

### Task Definition Revisions Are Immutable — Design for This

You cannot edit a task definition revision — every change creates a new one.
This is by design: it gives you a complete audit trail and enables instant
rollback. Plan your task definition fields carefully before registering.
In practice: use the form to create revision 1, review the JSON tab,
save the JSON to your repo as the canonical source of truth.

### awslogs-create-group: false Is the Correct Setting

Setting `awslogs-create-group: true` lets Fargate create the log group
automatically if it does not exist. This bypasses your retention policy —
auto-created groups have no retention and logs accumulate indefinitely.
Always create the log group explicitly (Step 3) and set `awslogs-create-group: false`.

### Always Set Log Driver Mode Explicitly

Since June 25 2025 the default changed from `blocking` to `non-blocking`.
Set `mode: non-blocking` and `max-buffer-size: 25m` explicitly in every task
definition — this documents the behaviour in the JSON itself and makes it
independent of any account-level default that may vary between environments.

### ECS Exec Must Be Enabled at Task Launch Time — Not After

`enable-execute-command` must be passed when the task is launched. You cannot
enable it on an already-running task. This means:
- Stop the existing task, relaunch with the flag — as shown in Step 9d
- In development/staging: always launch with `--enable-execute-command`
- In production: evaluate whether the security exposure is acceptable;
  restrict `ecs:ExecuteCommand` via IAM if needed

### Container Health Check Start Period Prevents Premature Failure

The `startPeriod` field (10 seconds in this demo) gives the container a
grace period before health check failures start counting. Without it,
the first health check runs immediately on container start — if your app
takes 2 seconds to start listening, the check might fail before the app
is ready. For slow-starting apps (Java, large Python environments): set
`startPeriod` to at least 2× the typical startup time.

---

## Resources Carried Forward to Demo 05

The following resources created in this demo are reused in Demo 05 and beyond.
**Do not delete them during cleanup.**

| Resource | Name | Used in |
|---|---|---|
| ECS Cluster | `finedge-cluster` | All demos |
| IAM Role | `ecsTaskExecutionRole` | All demos |
| CloudWatch Log Group | `/ecs/finedge-ledger-api` | All demos |
| Task Definition | `finedge-ledger-api:1` | Demo 05 (as baseline revision) |

---

## What's Deprecated — Do NOT Use

| Deprecated | Use Instead | Why |
|---|---|---|
| Fargate platform version pinned (e.g. `1.4.0`) | `LATEST` | AWS deprecates old versions; LATEST gets patches automatically |
| `awslogs-create-group: true` | Create log group explicitly first | Auto-created groups have no retention — logs accumulate and cost money |
| Log driver mode `blocking` | `non-blocking` | Default changed June 25 2025; blocking risks task stalls under load |
| `bridge` network mode for new ECS workloads | `awsvpc` | bridge is legacy; awsvpc is required for Fargate and recommended for EC2 |
| Hardcoding task public IP in config | ALB DNS name (Demo 03) | Task IPs change on every restart |
| Public subnet + public IP for production tasks | Private subnet + VPC endpoints | Public IP exposes task directly to internet |

---

## Cleanup — This Demo Only

> **Only clean up the resources listed below.** The cluster, IAM role,
> log group, and task definition revision 1 are used in Demo 05 and must
> be kept.

### What to Clean Up

| Resource | Why clean up | Keep? |
|---|---|---|
| Running Fargate task(s) | Fargate bills per second — stop when done testing | ❌ Stop |
| Security group `finedge-task-sg` | Demo 05 creates new SGs; this standalone-task SG is not needed | ❌ Delete |

### Console Cleanup Steps

1. **Stop all running tasks:**
   ECS → Clusters → `finedge-cluster` → Tasks tab →
   Select all running tasks → **Stop** → confirm

2. **Delete the security group:**
   EC2 → Security Groups → `finedge-task-sg` →
   Actions → **Delete security groups** → confirm

### CLI Cleanup

```bash
# 1. Stop all running tasks
for TASK in $(aws ecs list-tasks \
  --cluster "$CLUSTER_NAME" \
  --query 'taskArns[]' --output text); do
  aws ecs stop-task --cluster "$CLUSTER_NAME" --task "$TASK"
  echo "Stopped: $TASK"
done

# 2. Delete the task-specific security group
aws ec2 delete-security-group --group-id "$SG_ID"

echo "Demo 04 cleanup complete. Cluster, IAM role, log group, and task definition kept for Demo 05."
```

### Verify Cleanup

```bash
# Confirm no tasks are running
aws ecs list-tasks --cluster "$CLUSTER_NAME" \
  --query 'taskArns' --output text
# Expected: (empty)

# Confirm security group is deleted
aws ec2 describe-security-groups \
  --filters "Name=group-name,Values=finedge-task-sg" \
  --query 'SecurityGroups[*].GroupName' --output text
# Expected: (empty)

# Confirm carry-forward resources still exist
aws ecs describe-clusters --clusters "$CLUSTER_NAME" \
  --query 'clusters[0].status' --output text
# Expected: ACTIVE

aws iam get-role --role-name ecsTaskExecutionRole \
  --query 'Role.RoleName' --output text
# Expected: ecsTaskExecutionRole

aws logs describe-log-groups \
  --log-group-name-prefix "/ecs/finedge" \
  --query 'logGroups[0].logGroupName' --output text
# Expected: /ecs/finedge-ledger-api
```

---

## Quick CLI Reference

| What you need | Command |
|---|---|
| List clusters | `aws ecs list-clusters` |
| Describe cluster | `aws ecs describe-clusters --clusters <name>` |
| List task definitions | `aws ecs list-task-definitions --family-prefix <family>` |
| List running tasks | `aws ecs list-tasks --cluster <cluster>` |
| Describe task (get IP) | `aws ecs describe-tasks --cluster <cluster> --tasks <arn>` |
| Stop a task | `aws ecs stop-task --cluster <cluster> --task <arn>` |
| Shell into container | `aws ecs execute-command --cluster <cluster> --task <arn> --container <name> --command /bin/sh --interactive` |
| View log streams | `aws logs describe-log-streams --log-group-name /ecs/<family>` |
| Check active identity | `aws sts get-caller-identity` |

---

## What's Next

**Demo 05: ECS Service + ALB — Stable Endpoint, Rolling Deploys, Health Checks**

A standalone task is ephemeral — if it stops, it stays stopped. The public IP
changes on every restart. In Demo 05 we wrap the task in an ECS Service (which
keeps a desired number of tasks running and replaces failed ones automatically)
and add an Application Load Balancer (which provides a stable DNS name that
never changes regardless of task restarts or scaling events). We also introduce
the rolling deployment pattern and the circuit breaker. The cluster, execution
role, log group, and task definition created in this demo are used directly.